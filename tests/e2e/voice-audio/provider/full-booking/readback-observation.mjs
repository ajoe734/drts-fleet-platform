import { readbackClock } from "./readback-ipc.mjs";

// Lists of small rows. Each keeps its latest entries and counts the rest in
// dropped_rows, so a receipt with dropped_rows=0 lists every occurrence.
const abortNames = ["none", "TimeoutError", "AbortError", "other"];
// The worker names its own cancellations with fixed strings.
const abortReasons = new Map([
  ["confirmation_readback_caller_spoke", "caller_spoke"],
  ["confirmation_readback_superseded", "superseded"],
  ["confirmation_readback_stalled", "stalled"],
]);
abortNames.push(...abortReasons.values());
const isFlag = (value) => value === 0 || value === 1;
const rowLists = {
  changes: {
    limit: 20,
    shape: {
      code: (value) => Number.isSafeInteger(value) && value >= 0 && value <= 6,
      ms: 0,
      frames: 0,
      provider_frames: 0,
    },
  },
  turns: {
    limit: 200,
    shape: { ms: 0, interrupted: isFlag, output: isFlag, tools: isFlag },
  },
  nudges: { limit: 40, shape: { ms: 0, output_ms: null } },
  attempts: {
    limit: 40,
    shape: {
      begin_ms: 0,
      end_ms: null,
      completed: isFlag,
      abort: (value) => abortNames.includes(value),
      abort_ms: null,
    },
  },
};

// Installed only in the single-call worker child. The worker emits this event
// after the playback boundary and the API acknowledgement. Caller-side drain
// and RTP evidence remain independent. Keep no arguments, audio or error text.
function emptyStats() {
  return {
    turns: [],
    nudges: [],
    attempts: [],
    dropped_rows: 0,
    empty_turn_nudges: 0,
    confirmation_reasks: 0,
    confirmation_retry_limits: 0,
    confirmation_handoffs: 0,
    confirmation_handoffs_unavailable: 0,
    starts: 0,
    start_ms: [],
    completed: 0,
    interrupted: 0,
    interrupted_ms: [],
    failed: 0,
    failed_ms: [],
    retries: 0,
    created: 0,
    cleared: 0,
    capacity_stops: 0,
    follow_up_samples: 0,
    follow_up_deltas: 0,
    clear_reasons: [0, 0, 0, 0, 0],
    changes: [],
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

function addRow(stats, key, row) {
  const rows = stats[key];
  if (rows.length === rowLists[key].limit) {
    rows.shift();
    stats.dropped_rows++;
  }
  rows.push(row);
  return row;
}

// Only this fixed schema can cross from worker IPC into a receipt. Every
// value is a number except the abort name, which is one of abortNames.
export function validReadbackStats(stats) {
  function matches(value, shape, key) {
    if (shape === null && value === null) return true;
    if (typeof shape === "function") return shape(value);
    const list = rowLists[key];
    if (list)
      return (
        Array.isArray(value) &&
        value.length <= list.limit &&
        value.every((entry) => matches(entry, list.shape))
      );
    if (Array.isArray(shape))
      return (
        Array.isArray(value) &&
        (shape.length ? value.length === shape.length : value.length <= 10) &&
        value.every((n) => matches(n, 0))
      );
    if (shape && typeof shape === "object") {
      return (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).length === Object.keys(shape).length &&
        Object.keys(shape).every(
          (k) => Object.hasOwn(value, k) && matches(value[k], shape[k], k),
        )
      );
    }
    return Number.isSafeInteger(value) && value >= 0;
  }
  return matches(stats, emptyStats());
}

// NativeVoiceCallRoute assigns completedReadback immediately before the
// completion event. Observe the actual field there, and its only reset site.
// No field setters, extra product calls or promise continuations. The only
// substituted callback is the readback player, in watchPlayer below. Only a
// synchronous audio_output can reserve or cancel.
function observeOwnership({ route, echo, wrap, observation }) {
  const { stats, now } = observation;
  const routes = new WeakMap();
  const attempts = new WeakMap();
  const references = new WeakMap();
  let output;
  function transition(code) {
    addRow(stats, "changes", {
      code,
      ms: now(),
      frames: Math.floor(stats.follow_up_samples / 160),
      provider_frames: stats.follow_up_deltas,
    });
    observation.onChange?.();
  }
  // The abort signal of a readback exists only as an argument to its player.
  // Pass the same arguments, receiver and returned promise through. The
  // listener is registered first, so it reads the reason before the player
  // reacts. An abort after the readback has settled is not recorded.
  function watchPlayer(target) {
    const { options } = target;
    const play = options?.playConfirmationReadback;
    if (typeof play !== "function") return;
    const session = target.duplexSession;
    target.options = {
      ...options,
      playConfirmationReadback(...args) {
        // A fixed sentence of the worker itself. It confirms nothing.
        if (args[2]?.notice !== undefined) return play.apply(options, args);
        const attempt = addRow(stats, "attempts", {
          begin_ms: now(),
          end_ms: null,
          completed: 0,
          abort: "none",
          abort_ms: null,
        });
        attempts.set(session, attempt);
        const signal = args[1];
        const aborted = () => {
          if (attempt.end_ms !== null || attempt.abort_ms !== null) return;
          const name = signal.reason?.name;
          attempt.abort =
            name === "TimeoutError" || name === "AbortError"
              ? name
              : (abortReasons.get(signal.reason) ?? "other");
          attempt.abort_ms = now();
          observation.onChange?.();
        };
        if (signal?.aborted) aborted();
        else signal?.addEventListener("abort", aborted, { once: true });
        observation.onChange?.();
        return play.apply(options, args);
      },
    };
  }
  wrap(route, "handleDuplexEvent", function (original, args) {
    const event = args[0];
    if (event.kind === "tool_proposal" && !routes.has(this.duplexSession)) {
      routes.set(this.duplexSession, this);
      watchPlayer(this);
    }
    if (event.kind !== "audio_output" || !this.completedReadback)
      return original.apply(this, args);
    stats.follow_up_deltas++;
    const previous = output;
    output = { reference: this.echoReference, reservation: null };
    try {
      return original.apply(this, args);
    } finally {
      output = previous;
    }
  });
  if (typeof echo.reserveFollowUp === "function") {
    wrap(echo, "reserveFollowUp", function (original, args) {
      const result = original.apply(this, args);
      if (output?.reference === this)
        output.reservation =
          result === "full" ? "full" : result === "invalid" ? "invalid" : null;
      return result; // Includes the exact release function.
    });
    wrap(route, "cancelActiveResponse", function (original, args) {
      if (
        output?.reservation === "full" &&
        output.reference === this.echoReference &&
        this.completedReadback?.stoppedForCapacity === true
      ) {
        stats.capacity_stops++;
        transition(6);
      }
      return original.apply(this, args);
    });
  }
  wrap(echo, "recordFollowUp", function (original, args) {
    const state = references.get(this);
    const result = original.apply(this, args);
    if (state && args[1] instanceof Uint8Array && args[1].length) {
      // This callback is on actual PBX transmission, even for delayed
      // settlements and the legacy delta that exceeds capacity.
      stats.follow_up_samples += args[1].length;
      state.rejected = result === false;
      state.overflow = state.rejected && state.accepted;
      if (result === true) state.accepted = true;
    }
    return result;
  });
  wrap(route, "clearConfirmationReadback", function (original, args) {
    const readback = this.completedReadback;
    if (!readback) return original.apply(this, args);
    const reference = this.echoReference;
    const state = references.get(reference);
    const audio = output?.reference === reference ? output : undefined;
    const fence = this.fence;
    let reason = 5;
    if (state?.overflow || audio?.reservation === "full") reason = 1;
    else if (
      this.toolConnection.signal.aborted ||
      fence.owner !== "ai" ||
      fence.outputEpoch !== state?.epoch ||
      !this.duplexSession.connection?.sessionReady
    )
      reason = 3;
    else if (readback.currentGeneration !== fence.generation) reason = 2;
    else if (audio && audio.reservation !== "invalid" && !state?.rejected)
      reason = 4;
    const result = original.apply(this, args);
    if (this.completedReadback === undefined && references.delete(reference)) {
      stats.cleared++;
      stats.clear_reasons[reason - 1]++;
      transition(reason);
    }
    return result;
  });
  return (session, completed) => {
    // Without an event the connection was retired and end_ms stays null.
    const attempt = attempts.get(session);
    if (attempt?.end_ms === null) {
      attempt.end_ms = now();
      attempt.completed = Number(completed);
    }
    if (!completed) return;
    const current = routes.get(session);
    if (
      !current?.completedReadback ||
      !current.echoReference ||
      references.has(current.echoReference)
    )
      return;
    references.set(current.echoReference, { epoch: current.fence.outputEpoch });
    stats.created++;
    transition(0);
  };
}

export function observeReadback({
  route,
  echo,
  gemini,
  now = readbackClock(),
  consent = () => false,
}) {
  let completedAt;
  const stats = emptyStats();
  stats.begin_available = Number(
    typeof gemini.beginConfirmationInput === "function",
  );
  const active = () => completedAt !== undefined;
  // State of the provider turn in progress on the main socket.
  let interrupted = false;
  let output = false;
  let tools = false;
  let waiting;
  const observation = {
    active,
    stats,
    now,
    // Output means audio or a tool call on the wire. Text and usage do not
    // count. seq is the frame's arrival order, so a frame that arrived before
    // a prompt but was decoded after it cannot count as its answer.
    frame({ seq, at, produced, called, content }) {
      if (called) tools = true;
      if (produced) {
        output = true;
        if (waiting && seq > waiting.seq) {
          waiting.row.output_ms = at;
          waiting = undefined;
          observation.onChange?.();
        }
      }
      if (content?.interrupted === true) interrupted = true;
      if (content?.turnComplete !== true) return;
      addRow(stats, "turns", {
        ms: at,
        interrupted: Number(interrupted),
        output: Number(output),
        tools: Number(tools),
      });
      interrupted = output = tools = false;
      observation.onChange?.();
    },
    nudged(seq, at) {
      stats.empty_turn_nudges++;
      const row = addRow(stats, "nudges", { ms: at, output_ms: null });
      waiting = { seq, row };
    },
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

  const settled =
    typeof route.handleDuplexEvent === "function"
      ? observeOwnership({ route, echo, wrap, observation })
      : undefined;
  wrap(gemini, "appendApplicationEvent", function (original, args) {
    const type = args[0]?.event_type;
    if (type === "confirmation_readback_completed") {
      completedAt ??= performance.now();
      stats.completed++;
      stats.playback_ms ??= now();
      settled?.(this, true);
      observation.onChange?.();
    } else if (type === "confirmation_readback_interrupted") {
      stats.interrupted++;
      if (stats.interrupted_ms.length < 10) stats.interrupted_ms.push(now());
      settled?.(this, false);
      observation.onChange?.();
    }
    return original.apply(this, args);
  });
  // A summary that failed by itself sends no event. The worker plays it once
  // more, or hands the call over.
  if (settled) {
    wrap(route, "readbackFailed", function (original, args) {
      stats.failed++;
      if (stats.failed_ms.length < 10) stats.failed_ms.push(now());
      settled(this.duplexSession, false);
      observation.onChange?.();
      return original.apply(this, args);
    });
    wrap(route, "presentAgain", function (original, args) {
      stats.retries++;
      observation.onChange?.();
      return original.apply(this, args);
    });
  }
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
  // One echo reference per readback. Its first recorded frame is the hand-off
  // to the PBX leg, not proof that the caller has already heard it.
  if (typeof echo.recordSent === "function") {
    const started = new WeakSet();
    wrap(echo, "recordSent", function (original, args) {
      // The spoken-consent slot keeps a reference to the recording notice.
      if (!started.has(this) && !consent()) {
        started.add(this);
        stats.starts++;
        if (stats.start_ms.length < 10) stats.start_ms.push(now());
        observation.onChange?.();
      }
      return original.apply(this, args);
    });
  }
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
