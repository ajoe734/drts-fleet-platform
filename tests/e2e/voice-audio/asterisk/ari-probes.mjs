// ARI probe adapter for VOICE-E2E-ASTERISK-001-DEV-13. Turns raw ARI events and
// HTTP readbacks into the probe records lifecycle.mjs expects. Everything that
// touches the outside is injected, and importing this module does nothing.
// See README.md for the event mapping and the Asterisk 22.6.0 sources.

import {
  artifactRef,
  check,
  digestBytes,
  EvidenceError,
  hash,
  manifestBytes,
  nat,
  positive,
  shape,
  timestamp,
} from "../evidence/format.mjs";
import { inspectRuntime } from "./runtime.mjs";

const EVENTS = "ariProbes.events";
const COUNTERS = Object.freeze([
  "openProviderSessions",
  "orphanedFixtures",
  "orphanedOffers",
  "orphanedRecordings",
]);

const fn = (value, path) =>
  check(typeof value === "function", path, "expected_function");
const name = (value, path) =>
  check(
    typeof value === "string" && /^[A-Za-z0-9._-]{1,80}$/u.test(value),
    path,
    "invalid_format",
  );
const configShape = shape(
  {
    runNamespaceHash: hash,
    startedAt: timestamp,
    application: name,
    callerEndpoint: name,
    request: fn,
    subscribe: fn,
    clock(value, path) {
      check(
        value !== null && typeof value === "object",
        path,
        "expected_object",
      );
      fn(value.now, `${path}.now`);
      fn(value.sleep, `${path}.sleep`);
    },
    hashId: fn,
    storeArtifact: fn,
    counters: shape(Object.fromEntries(COUNTERS.map((key) => [key, fn]))),
  },
  {
    requestTimeoutMs: positive,
    waitTimeoutMs: positive,
    pollIntervalMs: positive,
  },
);

const text = (value) =>
  typeof value === "string" && value !== "" ? value : undefined;
const isMedia = (channelName) =>
  text(channelName)?.startsWith("WebSocket/") === true;

// Asterisk writes "%FT%T.%q%z", so the zone has no colon. Returns undefined for
// anything else. The caller decides whether that event was needed.
function offsetMs(value, startedAtMs) {
  const [, local, zone] =
    /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3})(Z|[+-]\d\d:?\d\d)$/u.exec(
      text(value) ?? "",
    ) ?? [];
  const calendar = new Date(`${local}Z`);
  if (
    Number.isNaN(calendar.valueOf()) ||
    calendar.toISOString() !== `${local}Z`
  ) {
    return undefined;
  }
  const at = Date.parse(
    zone === "Z"
      ? `${local}Z`
      : `${local}${zone.slice(0, 3)}:${zone.slice(-2)}`,
  );
  return Number.isNaN(at) ? undefined : at - startedAtMs;
}

/**
 * Creates the ARI-backed probes of one run. `subscribe(onMessage,
 * onInterrupted)` is called once, here. Spread the returned `probes` into
 * `runAsteriskLifecycle({ probes })` next to the caller's `probeRtpCounters`.
 */
export function createAriProbes(config) {
  configShape(config, "ariProbes");
  const {
    runNamespaceHash,
    startedAt,
    application,
    callerEndpoint,
    request,
    subscribe,
    clock,
    hashId,
    storeArtifact,
    requestTimeoutMs = 2000,
    waitTimeoutMs = 5000,
    pollIntervalMs = 50,
  } = config;
  const counters = { ...config.counters };
  const startedAtMs = Date.parse(startedAt);
  // chan_pjsip names a channel PJSIP/<endpoint>-<8 hex digits>. Matching all of
  // it keeps "trunk" apart from "trunk-b".
  const callerPrefix = `PJSIP/${callerEndpoint}-`;
  const isCaller = (channelName) =>
    channelName.startsWith(callerPrefix) &&
    /^[0-9a-f]{8}$/u.test(channelName.slice(callerPrefix.length));

  // Keep only the fields the probes read. Caller numbers, channel variables and
  // arguments are dropped on arrival, and arrival time is never recorded.
  const log = [];
  let interrupted = false;
  let teardownFailed = false;

  function onMessage(frame) {
    let event;
    try {
      event = JSON.parse(frame);
    } catch {
      event = undefined;
    }
    if (!/^[A-Za-z]{1,64}$/u.test(text(event?.type) ?? "")) {
      interrupted = true;
      return;
    }
    if (event.application !== application) return;
    // Another WebSocket registered this application and now gets its events.
    if (event.type === "ApplicationReplaced") interrupted = true;
    log.push({
      type: event.type,
      atMs: offsetMs(event.timestamp, startedAtMs),
      channelId: text(event.channel?.id),
      channelName: text(event.channel?.name) ?? "",
      callId: text(event.channel?.protocol_id),
      bridgeId: text(event.bridge?.id),
      cause: event.cause,
      causeText: event.cause_txt,
      soft: event.soft === true,
    });
  }

  function id(domain, value) {
    const hashed = hashId(domain, value);
    hash(hashed, "ariProbes.hashId");
    return hashed;
  }

  // Runs one injected call. Its own error may quote a URL, an ID or a
  // credential, so only a fixed code leaves.
  async function bounded(path, call) {
    const pending = new AbortController();
    const timer = new AbortController();
    const expired = Symbol("expired");
    let result;
    try {
      result = await Promise.race([
        (async () => call(pending.signal))(),
        clock
          .sleep(requestTimeoutMs, { signal: timer.signal })
          .then(() => expired),
      ]);
    } catch {
      throw new EvidenceError(path, "unavailable");
    } finally {
      timer.abort();
    }
    if (result === expired) {
      pending.abort();
      throw new EvidenceError(path, "timeout");
    }
    return result;
  }

  // Settles only if `test` held within the wait. A late success is a timeout.
  // One reading decides that and gives `waitedMs`, so a settled wait never
  // exceeds its limit. A wait that timed out ends at the limit, even if the
  // last read returned later.
  async function until(test) {
    const began = clock.now();
    for (;;) {
      const held = await test();
      const elapsed = clock.now() - began;
      if (held && elapsed <= waitTimeoutMs) {
        return { settled: true, waitedMs: Math.ceil(elapsed) };
      }
      if (held || elapsed >= waitTimeoutMs) {
        return { settled: false, waitedMs: waitTimeoutMs };
      }
      await clock.sleep(Math.min(pollIntervalMs, waitTimeoutMs - elapsed));
    }
  }

  const ari = (method, path) =>
    bounded(`ariProbes.request.${method}`, (signal) =>
      request({ method, path, signal }),
    );
  const resource = (kind, value) => `/${kind}/${encodeURIComponent(value)}`;

  async function get(kind, value) {
    const path = `ariProbes.get.${kind}`;
    const response = await ari("GET", resource(kind, value));
    if (response?.status === 404) return undefined;
    check(response?.status === 200, path, "unexpected_status");
    check(response.body?.id === value, path, "unexpected_body");
    return response.body;
  }

  async function list(kind) {
    const path = `ariProbes.list.${kind}`;
    const response = await ari("GET", `/${kind}`);
    check(response?.status === 200, path, "unexpected_status");
    check(
      Array.isArray(response.body) &&
        response.body.every((item) => text(item?.id) !== undefined),
      path,
      "unexpected_body",
    );
    return response.body;
  }

  const entries = (type, test) =>
    log.filter((entry) => entry.type === type && test(entry));

  // The channels and bridges the log ties to this call. The caller is known by
  // its PJSIP endpoint, the bridge by the caller joining it, and ExternalMedia
  // by joining that same bridge.
  function linked() {
    const unique = (values) => [
      ...new Set(values.filter((value) => value !== undefined)),
    ];
    const started = (test) =>
      unique(
        entries("StasisStart", (entry) => test(entry.channelName)).map(
          (entry) => entry.channelId,
        ),
      );
    const joined = (channelId) =>
      entries(
        "ChannelEnteredBridge",
        (entry) => entry.channelId === channelId,
      ).map((entry) => entry.bridgeId);
    const callers = started(isCaller);
    const bridges = unique(callers.flatMap(joined));
    const media = started(isMedia).filter((channelId) =>
      joined(channelId).some((bridgeId) => bridges.includes(bridgeId)),
    );
    return { callers, media, bridges };
  }

  function identify() {
    const { callers, media, bridges } = linked();
    check(callers.length > 0, EVENTS, "caller_start_missing");
    check(bridges.length > 0, EVENTS, "caller_bridge_join_missing");
    check(media.length > 0, EVENTS, "external_media_missing");
    check(
      callers.length === 1 && bridges.length === 1 && media.length === 1,
      EVENTS,
      "ambiguous_call",
    );
    return { callerId: callers[0], mediaId: media[0], bridgeId: bridges[0] };
  }

  // A gap may hide an earlier event or a second call, so nothing read from the
  // log counts as evidence after one.
  function uninterrupted() {
    check(!interrupted, EVENTS, "event_stream_interrupted");
  }

  // Earliest by event time, whatever order the events arrived in.
  function first(type, test) {
    const found = entries(type, test);
    for (const { atMs } of found) {
      check(atMs !== undefined, `${EVENTS}.timestamp`, "invalid_timestamp");
      check(atMs >= 0, `${EVENTS}.timestamp`, "event_before_execution");
    }
    return found.sort((a, b) => a.atMs - b.atMs)[0];
  }

  const firstOn = (type, channelId) =>
    first(type, (entry) => entry.channelId === channelId);

  function channelEnd(channelId) {
    const end = firstOn("ChannelDestroyed", channelId);
    // Redelivery is harmless. A channel cannot end twice.
    check(
      entries(
        "ChannelDestroyed",
        (entry) => entry.channelId === channelId,
      ).every(
        ({ atMs, cause, causeText }) =>
          atMs === end.atMs &&
          cause === end.cause &&
          causeText === end.causeText,
      ),
      EVENTS,
      "conflicting_channel_end",
    );
    return end;
  }

  function sipCallId(callerId) {
    const { callId } = firstOn("StasisStart", callerId);
    check(callId !== undefined, EVENTS, "sip_call_id_missing");
    return callId;
  }

  const callHashes = (callerId) => ({
    runNamespaceHash,
    callIdHash: id("call", sipCallId(callerId)),
    channelIdHash: id("channel", callerId),
  });

  // Counts everything on the isolated PBX, so a leaked channel the call was
  // never tied to still shows up.
  async function residue() {
    const { callers, media, bridges } = linked();
    const names = new Map(
      (await list("channels")).map((item) => [item.id, item.name]),
    );
    for (const channelId of [...callers, ...media]) {
      const channel = await get("channels", channelId);
      if (channel) names.set(channelId, channel.name);
    }
    const open = new Set((await list("bridges")).map((item) => item.id));
    for (const bridgeId of bridges) {
      if (await get("bridges", bridgeId)) open.add(bridgeId);
    }
    const openExternalMedia = [...names.values()].filter(isMedia).length;
    return {
      openChannels: names.size - openExternalMedia,
      openBridges: open.size,
      openExternalMedia,
    };
  }

  async function store(record) {
    const bytes = manifestBytes(record);
    const reference = artifactRef(digestBytes(bytes));
    await bounded("ariProbes.storeArtifact", (signal) =>
      storeArtifact(bytes, { signal }),
    );
    return reference;
  }

  async function cleanup(measured) {
    const counts = { ...measured };
    for (const key of COUNTERS) {
      const path = `ariProbes.counters.${key}`;
      counts[key] = await bounded(path, (signal) =>
        counters[key]({ runNamespaceHash, signal }),
      );
      nat(counts[key], path);
    }
    return { ...counts, trace: await store({ runNamespaceHash, counts }) };
  }

  const probe = (run) => async (ctx) => {
    check(
      ctx?.runNamespaceHash === runNamespaceHash,
      "ariProbes.context.runNamespaceHash",
      "run_mismatch",
    );
    try {
      return await run(ctx);
    } catch (error) {
      if (error instanceof EvidenceError) throw error;
      throw new EvidenceError("ariProbes", "unexpected_error");
    }
  };

  const probes = {
    probeInCall: probe(async () => {
      await until(() => {
        uninterrupted();
        return Object.values(linked()).every((ids) => ids.length > 0);
      });
      const { callerId, mediaId, bridgeId } = identify();
      const caller = await get("channels", callerId);
      const media = await get("channels", mediaId);
      const bridge = await get("bridges", bridgeId);
      const path = "ariProbes.inCall";
      check(caller && media && bridge, path, "resource_not_up");
      check(
        Array.isArray(bridge.channels) &&
          bridge.channels.includes(callerId) &&
          bridge.channels.includes(mediaId),
        path,
        "bridge_membership_mismatch",
      );
      check(
        caller.protocol_id === sipCallId(callerId),
        path,
        "sip_call_id_mismatch",
      );
      uninterrupted();
      const { callIdHash, channelIdHash } = callHashes(callerId);
      return {
        runNamespaceHash,
        ari: {
          callIdHash,
          channelIdHash,
          bridgeIdHash: id("bridge", bridgeId),
          // Same domain as the caller, so equal IDs still hash equal.
          externalMediaIdHash: id("channel", mediaId),
          source: "asterisk_ari",
          channelStartedMs: firstOn("StasisStart", callerId).atMs,
          bridgeJoinedMs: firstOn("ChannelEnteredBridge", callerId).atMs,
          externalMediaStartedMs: firstOn("StasisStart", mediaId).atMs,
        },
      };
    }),

    teardownCall: probe(async () => {
      const { callers, media, bridges } = linked();
      const failures = [];
      const attempt = async (step) => {
        try {
          await step();
        } catch (error) {
          failures.push(error);
        }
      };
      const gone = async (kind, value) =>
        (await until(async () => (await get(kind, value)) === undefined))
          .settled;
      // Let a hangup under way finish first. DELETE on a live channel replaces
      // its cause with 16 and adds a hangup request of its own.
      for (const channelId of callers) {
        await attempt(() => gone("channels", channelId));
      }
      for (const [kind, value] of [
        ...[...callers, ...media].map((channelId) => ["channels", channelId]),
        ...bridges.map((bridgeId) => ["bridges", bridgeId]),
      ]) {
        await attempt(async () => {
          const path = `ariProbes.delete.${kind}`;
          const { status } = (await ari("DELETE", resource(kind, value))) ?? {};
          check(
            status === 404 || (status >= 200 && status < 300),
            path,
            "unexpected_status",
          );
          check(await gone(kind, value), path, "not_released");
        });
      }
      teardownFailed = failures.length > 0;
      if (teardownFailed) throw failures[0];
    }),

    probeHangup: probe(async ({ callOutcome }) => {
      const { callerId } = identify();
      let end;
      let requested;
      await until(() => {
        uninterrupted();
        end = channelEnd(callerId);
        requested = firstOn("ChannelHangupRequest", callerId);
        return end && requested;
      });
      if (!end || !requested) return undefined;
      const remote = callOutcome === "interrupted" ? "abort" : "ua";
      return {
        ...callHashes(callerId),
        // The request's own `cause` is a soft-hangup flag after an ARI DELETE.
        cause: end.cause,
        causeText: end.causeText,
        initiatedBy: requested.soft ? "pbx" : remote,
        endedMs: requested.atMs,
      };
    }),

    probePostHangup: probe(async () => {
      const { callerId, mediaId, bridgeId } = identify();
      let open;
      const { settled, waitedMs } = await until(async () => {
        open = await residue();
        return Object.values(open).every((count) => count === 0);
      });
      check(
        !teardownFailed || Object.values(open).some((count) => count > 0),
        "ariProbes.postHangup",
        "teardown_unverified",
      );
      return {
        runNamespaceHash,
        wait: {
          timeoutMs: waitTimeoutMs,
          waitedMs,
          timedOut: !settled,
          ...(settled
            ? { settledAtMs: waitedMs }
            : {
                lastObserved: Object.entries(open)
                  .map(([key, count]) => `${key}=${count}`)
                  .join(" "),
              }),
        },
        releasedResourceIds: {
          channelIdHash: id("channel", callerId),
          bridgeIdHash: id("bridge", bridgeId),
          externalMediaIdHash: id("channel", mediaId),
        },
        cleanup: await cleanup(open),
      };
    }),

    probeChannelEnd: probe(async () => {
      const { callerId, mediaId, bridgeId } = identify();
      let end;
      const { settled } = await until(() => {
        uninterrupted();
        end = channelEnd(callerId);
        return (
          end &&
          channelEnd(mediaId) &&
          first("BridgeDestroyed", (entry) => entry.bridgeId === bridgeId)
        );
      });
      // Without all three ends the record is incomplete. An exception here would
      // also hide a measured residual behind this probe's own failure.
      if (!settled) return undefined;
      const events = log.map((entry) => ({
        type: entry.type,
        atMs: entry.atMs ?? null,
        ...(entry.channelId && {
          channelIdHash: id("channel", entry.channelId),
        }),
        ...(entry.bridgeId && { bridgeIdHash: id("bridge", entry.bridgeId) }),
        ...(Number.isSafeInteger(entry.cause) && { cause: entry.cause }),
        ...(entry.soft && { soft: true }),
      }));
      // Event order, not arrival order, so late delivery gives the same bytes.
      const order = (event) =>
        `${String(event.atMs ?? "").padStart(16, "0")} ${JSON.stringify(event)}`;
      events.sort((a, b) => {
        const [left, right] = [order(a), order(b)];
        return left < right ? -1 : Number(left > right);
      });
      return {
        ...callHashes(callerId),
        channelEndedMs: end.atMs,
        timeline: await store({ runNamespaceHash, startedAt, events }),
      };
    }),

    probePostCancel: probe(async ({ phase }) => {
      // ARI objects live in the PBX process, and ARI is gone with it. runtime.mjs
      // sets these two states only after the process has exited, and knows no
      // runtime for a call aborted before its start.
      const runtime = inspectRuntime(runNamespaceHash);
      const noProcess = runtime
        ? runtime.status === "cancelled" || runtime.status === "stopped"
        : phase === "before_start";
      return cleanup(
        noProcess
          ? { openChannels: 0, openBridges: 0, openExternalMedia: 0 }
          : await residue(),
      );
    }),
  };

  subscribe(onMessage, () => {
    interrupted = true;
  });
  return { probes };
}
