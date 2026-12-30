// Synthetic routing inside one network-none container. Each gateway receives
// only its own ARI stream. Both use run.mjs's API, line and isolated PostGIS.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { createCorrelationHasher } from "../../evidence/validate.mjs";
import {
  loopbackCallerPorts,
  requireValue as check,
} from "../../rtp/pbx-capture.mjs";
import { PINS } from "../readiness.mjs";
import { startAriRelay } from "./ari-relay.mjs";
import { nodes } from "./staging.mjs";
import {
  checkDrain,
  checkEffects,
  checkNodes,
  checkOverlap,
  checkReceipt,
  checkResources,
  dialog,
  effects,
  receipt,
  refusal,
} from "./failover-evidence.mjs";

const callers = {
  primary: "+886900000123",
  standby: "+886900000124",
  reject: "+886900000125",
};
const nowUs = () => Date.now() * 1000;
const read = (path) => readFileSync(path, "utf8");
const makeDir = (path) => {
  mkdirSync(path, { mode: 0o700 });
  return path;
};

async function request(port, path, options) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    signal: AbortSignal.timeout(5000),
    ...options,
  });
  // The PBX's HTTP listener can precede its ARI modules.
  if (response.status === 404) {
    await response.body.cancel();
    return { status: 404 };
  }
  return { status: response.status, body: await response.json() };
}

async function provider(worker) {
  const reply = once(worker, "message", { signal: AbortSignal.timeout(3000) });
  worker.send("provider-stats");
  return (await reply)[0];
}

function checkProvider(stats, call, ended) {
  const admission = stats.admissions[0];
  check(
    stats.opened === 1 &&
      stats.open === Number(!ended) &&
      stats.inputFrames >= 6 &&
      stats.replies === 1 &&
      (!ended || stats.markers >= 10),
    "unexpected_provider_session",
  );
  check(
    stats.admissions.length === 1 &&
      admission.status >= 200 &&
      admission.status < 300 &&
      admission.channel === call.channel &&
      admission.session === call.bound.session &&
      admission.leg === call.bound.leg &&
      admission.recording === false,
    "unbound_api_admission",
  );
  check(stats.closures.length === Number(ended), "unexpected_api_close_count");
  if (ended) {
    const close = stats.closures[0];
    check(
      close.status >= 200 &&
        close.status < 300 &&
        close.closed === true &&
        close.session === call.bound.session &&
        close.channel === call.channel,
      "unbound_api_close",
    );
  }
}

function checkEvents(node, expected, ended) {
  const { events, gaps, entity } = node;
  check(
    !gaps.length && events.every((e) => e.asterisk_id === entity),
    "wrong_or_interrupted_ari_stream",
  );
  const starts = events.filter((e) => e.type === "StasisStart");
  const matches = (type, id) =>
    events.filter((e) => e.type === type && e.channel?.id === id);
  check(starts.length === expected.length + 1, "unexpected_stasis_start");
  for (const call of expected) {
    const start = starts.filter((e) => e.channel.protocol_id === call.callId);
    check(
      start.length === 1 && start[0].channel.id === call.channel,
      "wrong_ari_dialog",
    );
    const closed = ended || call.role === "reject";
    check(
      matches("ChannelDestroyed", call.channel).length === Number(closed) &&
        matches("StasisEnd", call.channel).length === Number(closed),
      "unexpected_channel_end",
    );
  }
  const media = starts.filter((e) => e.channel.name.startsWith("WebSocket/"));
  check(
    media.length === 1 &&
      matches("ChannelDestroyed", media[0].channel.id).length === Number(ended),
    "unexpected_external_media",
  );
  const created = events.filter((e) => e.type === "BridgeCreated");
  const destroyed = events.filter((e) => e.type === "BridgeDestroyed");
  check(
    created.length === 1 &&
      destroyed.length === Number(ended) &&
      (!ended || destroyed[0].bridge.id === created[0].bridge.id),
    "unexpected_bridge",
  );
  const ids = [expected[0].channel, media[0].channel.id];
  for (const id of ids) {
    const entered = matches("ChannelEnteredBridge", id);
    check(
      entered.length === 1 && entered[0].bridge.id === created[0].bridge.id,
      "unbound_bridge",
    );
  }
  return { media: ids[1], bridge: created[0].bridge.id };
}

export async function runFailover(ctx) {
  const {
    summary,
    until,
    log,
    stop,
    exited,
    database,
    fixture,
    endpoint,
    app,
  } = ctx;
  const root = makeDir(`${ctx.evidence}/failover`);
  const hash = createCorrelationHasher(ctx.runKey);
  const cleanups = [];
  const started = nowUs();
  const ms = (us) => (us - started) / 1000;
  const own = (child) => {
    cleanups.push(() => stop(child));
    return child;
  };
  const snapshot = async (name, count, closed) => {
    const counts = await effects(database);
    summary.effects[name] = counts;
    checkEffects(counts, count, closed);
  };
  summary.line = {
    binding: hash("line", fixture.lineBindingId),
    scope: hash("scope", fixture.scopeId),
    route: hash("route", fixture.routeProfileId),
    version: fixture.routeProfileVersion,
  };
  summary.effects = {};
  summary.ready = {};

  async function startNode(role) {
    const ports = nodes[role];
    const directory = makeDir(`${root}/${role}`);
    const { stage, password } = await ctx.stagePbx(role, {
      node: role,
      dnis: fixture.dnis,
    });
    const pbx = ctx.pbxDriver(stage, `${directory}/pbx-console.log`);
    // The single-call CLI preflight expects port 15060. Reuse the controlled
    // spawn, then verify the actual sockets, version and entity on both peers.
    pbx.driver.spawn({
      environment: "isolated_hosted",
      candidateSha: ctx.candidateSha,
      runNamespaceHash: hash("run", randomUUID()),
    });
    own(pbx.process);
    const authorization = `Basic ${Buffer.from(`${app}:${password}`).toString("base64")}`;
    const ari = async (path, booting = false) => {
      const { status, body } = await request(ports.ari, `/ari${path}`, {
        headers: { authorization },
      });
      if (booting && status === 404) return;
      check(status === 200, `${role} ARI ${path} HTTP ${status}`);
      return body;
    };
    const info = await until(
      `${role} PBX startup`,
      async () => {
        check(!exited(pbx.process), `${role} PBX exited`);
        try {
          return await ari("/asterisk/info", true);
        } catch (error) {
          if (error.cause?.code !== "ECONNREFUSED") throw error;
        }
      },
      20000,
    );
    const entity = info.system.entity_id;
    check(
      info.system.version === PINS.asteriskVersion && info.config.name === role,
      "unexpected_pbx_version_or_name",
    );
    const owner = async (port, protocol, process) => {
      const sockets = await ctx.text("ss", [protocol, `sport = :${port}`]);
      check(
        sockets.trim().split("\n").length === 1 &&
          sockets.includes(`pid=${process.pid},`),
        `${role} unexpected owner of ${port}`,
      );
    };
    const events = [],
      gaps = [];
    const relay = await startAriRelay({
      port: ports.relay,
      target: ports.ari,
      onEvent: (raw) => events.push(JSON.parse(raw)),
      onGap: (reason) => gaps.push(reason),
      onMediaText: () => {},
    });
    cleanups.push(() => relay.close());
    const facts = (summary[role] = { entity, version: info.system.version });
    const key = ctx.secret();
    const worker = ctx.startWorker(directory, password, role, key);
    cleanups.push(async () => {
      await stop(worker, "SIGTERM", 20000);
      const outcome = read(`${directory}/worker.log`).match(
        /Drain complete\. Drained \d+ sessions \(timedOut: (true|false)\)/u,
      );
      if (outcome && !facts.drain) facts.timedOut = outcome[1] === "true";
    });
    let subscribed = false;
    void relay.connected.then(() => {
      subscribed = true;
    });
    await until(
      `${role} ARI subscription`,
      () => {
        check(!exited(worker), `${role} Worker exited`);
        return subscribed;
      },
      30000,
    );
    await owner(ports.sip, "-Hnlup", pbx.process);
    await owner(ports.ari, "-Hnltp", pbx.process);
    await owner(ports.worker, "-Hnltp", worker);
    check(
      (await ari(`/applications/${app}`)).name === app,
      "missing_ari_application",
    );
    const gateway = (path) => request(ports.worker, path);
    async function drain() {
      const response = await request(ports.worker, "/drain", {
        method: "POST",
        headers: { "x-drts-internal-key": key },
      });
      check(
        response.status === 202 && response.body.status === "drain_initiated",
        "drain_refused",
      );
      return response.status;
    }
    cleanups.push(() => {
      facts.ariEvents = events.map((e) => e.type);
      facts.gaps = gaps;
    });
    return {
      role,
      ports,
      stage,
      worker,
      directory,
      facts,
      events,
      gaps,
      ari,
      gateway,
      drain,
      entity,
    };
  }

  async function ready(node, name, active, draining = false) {
    const { status, body } = await node.gateway("/ready");
    const metrics = await node.gateway("/status");
    const pbx = metrics.body.pbx;
    summary.ready[name] = {
      status,
      ready: body.ready,
      reason: body.reason,
      ...pbx,
    };
    check(
      status === (draining ? 503 : 200) &&
        body.ready === !draining &&
        (!draining || body.reason === "draining") &&
        metrics.status === 200 &&
        pbx.ariConnected &&
        pbx.draining === draining &&
        pbx.activeCarrierCalls === active &&
        pbx.pendingCarrierWork === Boolean(active),
      `${name} unexpected readiness`,
    );
  }

  async function dial(node, role) {
    const directory = makeDir(`${root}/ua-${role}`);
    const { sip, rtp } = loopbackCallerPorts(
      { primary: 0, standby: 1, reject: 2 }[role],
    );
    const captureLog = `${directory}/capture.log`;
    const pcap = `${directory}/sip-rtp.pcap`;
    const fd = log(captureLog);
    const capture = own(
      spawn(
        "tcpdump",
        [
          ..."-n -U --immediate-mode -B 32768 -s 0 -i lo -w".split(" "),
          pcap,
          `ip and src host 127.0.0.1 and dst host 127.0.0.1 and udp and (port ${sip} or port ${rtp})`,
        ],
        { stdio: ["ignore", fd, fd] },
      ),
    );
    await until(
      "capture listening",
      () => read(captureLog).includes("listening on lo"),
      5000,
    );
    const caller = callers[role];
    const ua = own(
      spawn("python3", ["-B", `${ctx.here}/ua.py`, directory, caller, role], {
        stdio: ["pipe", "pipe", log(`${directory}/ua.log`)],
      }),
    );
    const call = { role, ua, caller, frames: 0 };
    ua.stdin.on("error", () => {});
    createInterface({ input: ua.stdout }).on("line", (line) => {
      if (!line.startsWith("{")) return;
      const event = JSON.parse(line);
      if (event.call_id) call.callId = event.call_id;
      if (event.frames !== undefined) call.frames = event.frames;
      if (event.event === "refused") call.status = event.status;
      if (event.event === "ended") call.order = event.order;
    });
    call.finish = async () => {
      if (role !== "reject") ua.stdin.write("hangup\n");
      await until(`${role} UA exit`, () => exited(ua), 10000);
      check(
        ua.exitCode === 0 && (role === "reject" || call.order === "hangup"),
        `${role} UA failure, see ua.log`,
      );
      await delay(300);
      await stop(capture, "SIGINT");
      check(
        capture.exitCode === 0 &&
          /^0 packets dropped by kernel$/mu.test(read(captureLog)),
        "capture_loss",
      );
      return readFileSync(pcap);
    };
    await until(
      `${role} UA dialog`,
      () => {
        if (exited(ua) && !call.callId)
          throw new Error(`${role} UA failed, see ua.log`);
        return call.callId;
      },
      20000,
    );
    const start = await until(
      `${role} SIP to Stasis`,
      () =>
        node.events.find(
          (e) =>
            e.type === "StasisStart" && e.channel.protocol_id === call.callId,
        ),
      5000,
    );
    check(
      start.asterisk_id === node.entity &&
        start.channel.name.startsWith(`PJSIP/${endpoint}-`) &&
        start.args[0] === fixture.dnis &&
        start.args[1] === caller,
      "wrong_stasis_origin",
    );
    call.channel = start.channel.id;
    if (role === "reject") return call;
    call.bound = await until(
      `${role} admission receipt`,
      async () => {
        check(!exited(ua), `${role} ended before receipt`);
        return receipt(ctx, call.channel, caller);
      },
      15000,
    );
    const { session, leg, call: crm } = call.bound;
    node.facts.ids = {
      sip: hash("call", call.callId),
      channel: hash("channel", call.channel),
      session: hash("session", session),
      leg: hash("leg", leg),
      crm: hash("crm", crm),
    };
    await until(`${role} audible reply`, () => call.frames >= 12, 10000);
    return call;
  }

  async function live(node, call, expected) {
    check(!exited(call.ua), "ua_already_ended");
    const { media, bridge } = checkEvents(node, expected, false);
    const channels = await node.ari("/channels");
    const bridges = await node.ari("/bridges");
    check(
      channels.length === 2 &&
        bridges.length === 1 &&
        bridges[0].id === bridge &&
        bridges[0].channels.length === 2 &&
        [call.channel, media].every(
          (id) =>
            channels.some((c) => c.id === id && c.state === "Up") &&
            bridges[0].channels.includes(id),
        ),
      "missing_live_bridge",
    );
    checkProvider(await provider(node.worker), call, false);
    checkReceipt(
      await receipt(ctx, call.channel, call.caller),
      call.bound,
      false,
    );
    node.facts.live = {
      bridge: hash("bridge", bridge),
      media: hash("channel", media),
      heard: call.frames,
    };
  }

  async function finish(node, call, expected) {
    const decoded = dialog(await call.finish(), node.role, call.callId);
    const { facts } = node;
    facts.sip = {
      answeredMs: ms(decoded.answeredUs),
      inviteMs: ms(decoded.inviteUs),
      ackMs: ms(decoded.ackUs),
      byeMs: ms(decoded.byeUs),
      byeOkMs: ms(decoded.byeOkUs),
      afterBye: decoded.afterBye,
      heard: call.frames,
    };
    const row = await until(
      `${node.role} durable close`,
      async () => {
        const current = await receipt(ctx, call.channel, call.caller);
        return current?.dialog === "closed" && current;
      },
      10000,
    );
    const {
      owner,
      media,
      dialog: dialogState,
      crm,
      endings,
      commit,
      recording,
    } = row;
    facts.terminal = {
      owner,
      media,
      dialog: dialogState,
      crm,
      endings,
      commit,
      recording,
    };
    checkReceipt(row, call.bound, true);
    const stats = await until(
      `${node.role} provider and carrier close`,
      async () => {
        const result = await provider(node.worker);
        return result.open === 0 && result.closures.length && result;
      },
      6000,
    );
    checkProvider(stats, call, true);
    facts.api = {
      admission: stats.admissions[0].status,
      recordingEligible: stats.admissions[0].recording,
      closure: stats.closures[0].status,
      providerSessions: stats.opened,
      markerFrames: stats.markers,
    };
    // SIGTERM joins the actual POST /drain promise, whose result the formal
    // server logs only in its shutdown handler. Exit code alone hides timeouts.
    if (node.role === "standby") facts.drainStatus = await node.drain();
    await stop(node.worker, "SIGTERM", 20000);
    facts.drain = checkDrain(
      read(`${node.directory}/worker.log`),
      node.worker.exitCode,
    );
    checkEvents(node, expected, true);
    facts.remaining = {
      channels: (await node.ari("/channels")).length,
      bridges: (await node.ari("/bridges")).length,
      stored: (await node.ari("/recordings/stored")).length,
      files: readdirSync(`${node.stage}/spool`, {
        recursive: true,
        withFileTypes: true,
      }).filter((f) => f.isFile()).length,
      open: stats.open,
      gaps: node.gaps.length,
    };
    checkResources(facts.remaining);
    return decoded;
  }

  try {
    await snapshot("initial", 0, 0);
    const primary = await startNode("primary");
    const standby = await startNode("standby");
    checkNodes(primary.entity, standby.entity);
    await ready(primary, "beforeA", 0);
    await ready(standby, "beforeAStandby", 0);
    let target = primary;
    const a = await dial(target, target.role);
    await live(primary, a, [a]);
    await snapshot("beforeDrain", 1, 0);
    target = standby;
    summary.newTarget = target.role;
    primary.facts.drainStatus = await primary.drain();
    const drainUs = nowUs();
    summary.drainMs = ms(drainUs);
    await ready(primary, "draining", 1, true);
    await ready(standby, "beforeB", 0);
    const attempt = await dial(primary, "reject");
    const rejected = refusal(await attempt.finish(), attempt);
    summary.rejected = {
      status: rejected.status,
      inviteMs: ms(rejected.inviteUs),
      ackMs: ms(rejected.ackUs),
      sip: hash("call", attempt.callId),
      channel: hash("channel", attempt.channel),
    };
    // A negative SIP reply alone could also be a PBX routing error.
    // Require the draining Worker's own ARI hangup on that exact channel.
    const { hangups } = await provider(primary.worker);
    check(
      hangups.length === 1 &&
        hangups[0].channel === attempt.channel &&
        hangups[0].status === 204,
      "missing_gateway_refusal",
    );
    summary.rejected.ariHangup = hangups[0].status;
    await live(primary, a, [a, attempt]);
    await snapshot("afterRefusal", 1, 0);
    const b = await dial(target, target.role);
    await ready(primary, "duringB", 1, true);
    await ready(standby, "duringA", 1);
    await live(primary, a, [a, attempt]);
    await live(standby, b, [b]);
    for (const key of Object.keys(primary.facts.ids))
      check(primary.facts.ids[key] !== standby.facts.ids[key], `reused_${key}`);
    await snapshot("overlap", 2, 0);
    const overlapUs = nowUs();
    summary.markerMs = ms(overlapUs);
    const initial = [a.frames, b.frames];
    for (const call of [a, b]) call.ua.stdin.write("overlap\n");
    await until(
      "concurrent return audio",
      () => a.frames >= initial[0] + 32 && b.frames >= initial[1] + 32,
      5000,
    );
    summary.heardDuringOverlap = {
      primary: a.frames - initial[0],
      standby: b.frames - initial[1],
    };
    const first = await finish(primary, a, [a, attempt]);
    await ready(standby, "afterA", 1);
    await live(standby, b, [b]);
    await snapshot("onlyB", 2, 1);
    const last = await finish(standby, b, [b]);
    summary.media = checkOverlap(
      first,
      last,
      { ...rejected, callId: attempt.callId },
      drainUs,
      overlapUs,
    );
    checkReceipt(await receipt(ctx, a.channel, a.caller), a.bound, true);
    await snapshot("closed", 2, 2);
    checkEvents(primary, [a, attempt], true);
    checkEvents(standby, [b], true);
  } catch (error) {
    summary.error = error.message;
    throw error;
  } finally {
    const failures = [];
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error.message);
      }
    }
    if (failures.length) {
      summary.cleanupFailures = failures;
    }
  }
  if (summary.cleanupFailures)
    throw new Error(summary.cleanupFailures.join(", "));
}
