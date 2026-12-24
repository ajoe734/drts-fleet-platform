import { createHash } from "node:crypto";
import { FaultExecutionCancelled } from "./fault-execution.mjs";

// The control functions of the three RTP faults, for createFaultBoundaries.
// They change the loopback device of the network namespace that `run` executes
// in, so it has to be an isolated one. See the README for the interface.

const KINDS = {
  // Dropped at egress: the sender gets no error and a capture never sees it.
  // One packet in sixteen, by its RTP sequence number.
  rtp_loss: {
    family: "netdev",
    hook: 'egress device "lo"',
    match: "@th,80,16 & 0x000f == 5",
    requiredPackets: 3,
  },
  // Less than one 20 ms packet of variation, so that nothing is reordered.
  rtp_jitter: {
    family: "ip",
    hook: "output",
    match: "",
    delay: ["40ms", "8ms"],
    requiredPackets: 10,
  },
  // One packet in sixteen arrives behind the next two or three.
  rtp_reorder: {
    family: "ip",
    hook: "output",
    match: "@th,80,16 & 0x000f == 9",
    delay: ["50ms"],
    requiredPackets: 3,
  },
};

// How often a counter or a queue is read: once per 20 ms packet.
const POLL_MS = 20;
// Longer than any packet is held back.
const DRAIN_MS = 100;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const nat = (value) => Number.isSafeInteger(value) && value >= 0;
const isPort = (value) => nat(value) && value > 0 && value <= 0xffff;

// A qdisc has no name, only a 16-bit handle. Leave out 1:, which is what
// people type, and the upper half, which the kernel hands out itself.
function qdiscMajor(claimId) {
  const digest = createHash("sha256").update(claimId).digest();
  return (2 + (digest.readUInt16BE(0) % 0x7ffe)).toString(16);
}

/**
 * @param clock The same clock as createFaultBoundaries.
 * @param run `(file, args) => Promise<string>` runs one command without a shell
 *   and returns its stdout. It rejects when the command fails, and in any case
 *   settles only once the process has ended, so it needs a timeout of its own.
 * @param rtpPort `({ direction, channelIdHash })` returns the UDP port that
 *   direction of that channel is sent to, or nothing if it is not known.
 * @param requiredPackets Packets to impair before a fault counts, by kind.
 */
export function createRtpFaultControls({
  clock,
  run,
  rtpPort,
  requiredPackets = {},
} = {}) {
  for (const [name, value] of Object.entries({
    "clock.now": clock?.now,
    "clock.at": clock?.at,
    run,
    rtpPort,
  }))
    if (typeof value !== "function")
      throw new TypeError(`missing_rtp_control_option:${name}`);
  for (const [kind, count] of Object.entries(requiredPackets))
    if (!Object.hasOwn(KINDS, kind) || !nat(count) || count === 0)
      throw new TypeError(`invalid_required_packets:${kind}`);

  const claims = new Map();
  // Jitter and reordering both need the only root qdisc of lo.
  let rootClaim = null;

  function claimOf(claimId) {
    if (typeof claimId !== "string" || !UUID.test(claimId))
      throw new FaultExecutionCancelled("invalid_claim_id");
    if (!claims.has(claimId)) {
      const claim = {
        table: `fault_${claimId.replaceAll("-", "_")}`,
        major: qdiscMajor(claimId),
        applying: false,
        changed: false, // A command that changes the network was started.
        rooted: false, // So was the one that adds the root qdisc.
        stopped: false,
        command: null,
        removal: null,
        installed: Promise.withResolvers(),
      };
      claim.installed.promise.catch(() => {}); // Nobody may be observing.
      claims.set(claimId, claim);
    }
    return claims.get(claimId);
  }

  async function readQdiscs() {
    const list = JSON.parse(
      await run("tc", ["-s", "-j", "qdisc", "show", "dev", "lo"]),
    );
    const root = list.find((qdisc) => qdisc.root === true);
    if (!root) throw new Error("root_qdisc_unreadable");
    return { list, root };
  }

  /** The family of the claim's table, or undefined when there is no table. */
  async function readTable({ table }) {
    const { nftables } = JSON.parse(await run("nft", ["-j", "list", "tables"]));
    return nftables.find((entry) => entry.table?.name === table)?.table.family;
  }

  async function readCounter({ table }, family) {
    const { nftables } = JSON.parse(
      await run("nft", ["-j", "list", "table", family, table]),
    );
    const { rule } = nftables.find((entry) => entry.rule);
    const { counter } = rule.expr.find((part) => part.counter);
    if (!nat(counter.packets)) throw new Error("counter_unreadable");
    return counter.packets;
  }

  // The table is created first and deleted last. While it exists, a root qdisc
  // with the claim's handle is the claim's own, and nobody else's.
  async function install(kind, claim, trigger, signal) {
    const { family, hook, match, delay } = KINDS[kind];
    const { table, major } = claim;
    const proceed = () => {
      if (claim.stopped || signal.aborted) throw new Error("apply_stopped");
    };
    const change = (file, args) => {
      proceed();
      claim.changed = true;
      claim.command = (async () => run(file, args))();
      return claim.command;
    };

    const { direction, channelIdHash } = trigger;
    const port = await rtpPort({ direction, channelIdHash });
    if (!isPort(port)) throw new FaultExecutionCancelled("rtp_port_unknown");
    if (delay) {
      proceed();
      if (rootClaim) throw new FaultExecutionCancelled("root_qdisc_in_use");
      rootClaim = claim;
      if ((await readQdiscs()).root.kind !== "noqueue")
        throw new FaultExecutionCancelled("root_qdisc_in_use");
    }

    await change("nft", ["create", "table", family, table]);
    let verdict = "drop";
    if (delay) {
      const root = ["root", "handle", `${major}:`];
      // Everything uses the first band, except what the rule sends to 2.
      const bands = ["prio", "bands", "2", "priomap", ...Array(16).fill("0")];
      claim.rooted = true;
      try {
        await change("tc", ["qdisc", "add", "dev", "lo", ...root, ...bands]);
      } catch (error) {
        const { kind: present, handle } = (await readQdiscs()).root;
        if (present === "noqueue" || handle === `${major}:`) throw error;
        // Another process was faster. The kernel never replaces its qdisc.
        claim.rooted = false;
        await removeClaim(claim);
        throw new FaultExecutionCancelled("root_qdisc_in_use");
      }
      const band = ["parent", `${major}:2`, "netem", "delay", ...delay];
      await change("tc", ["qdisc", "add", "dev", "lo", ...band]);
      // As a number, because nft does not read `4a3f:2` as a class.
      verdict = `meta priority set 0x${major}0002`;
    }
    // Last, so that the counter only has packets that were impaired.
    await change("nft", [
      `add chain ${family} ${table} fault { type filter hook ${hook} priority 0; policy accept; }; ` +
        `add rule ${family} ${table} fault udp dport ${port} ${match} counter ${verdict}`,
    ]);
  }

  // Deleting a qdisc discards what it still holds, and that would turn jitter
  // and reordering into loss. With a rate instead of a delay, netem sends all
  // of it in time, and nothing newer overtakes it.
  async function drain({ major }) {
    const parent = `${major}:2`;
    const band = ["parent", parent, "netem", "delay", "0ms", "rate", "1gbit"];
    await run("tc", ["qdisc", "change", "dev", "lo", ...band]);
    const deadlineMs = clock.now() + DRAIN_MS;
    while (clock.now() < deadlineMs) {
      const { list } = await readQdiscs();
      if (list.find((qdisc) => qdisc.parent === parent).qlen === 0) return;
      await new Promise((resolve) => clock.at(clock.now() + POLL_MS, resolve));
    }
  }

  // Whether a deletion worked is read back, whatever the command replied.
  async function erase(file, args, isGone) {
    let cause;
    try {
      await run(file, args);
    } catch (error) {
      cause = error;
    }
    if (!(await isGone())) throw new Error("not_removed", { cause });
  }

  async function clean(claim) {
    const { table, major } = claim;
    // A command that was already started can still take effect. No other one
    // follows it, because the claim is stopped.
    await Promise.allSettled([claim.command]);
    const family = await readTable(claim);
    if (family === "ip" || claim.rooted) {
      const isGone = async () =>
        (await readQdiscs()).root.handle !== `${major}:`;
      if (!(await isGone())) {
        // Leaving the fault in place is worse than losing its last packets.
        await drain(claim).catch(() => {});
        const own = ["root", "handle", `${major}:`, "prio"];
        await erase("tc", ["qdisc", "del", "dev", "lo", ...own], isGone);
      }
    }
    if (family)
      await erase(
        "nft",
        ["delete", "table", family, table],
        async () => !(await readTable(claim)),
      );
    if (rootClaim === claim) rootClaim = null;
    return true;
  }

  function removeClaim(claim) {
    claim.stopped = true;
    claim.removal ??= clean(claim).finally(() => {
      claim.removal = null;
    });
    return claim.removal;
  }

  function control(kind) {
    const required = requiredPackets[kind] ?? KINDS[kind].requiredPackets;
    return Object.freeze({
      async apply(trigger, { claimId, signal }) {
        const claim = claimOf(claimId);
        if (claim.applying || claim.stopped)
          throw new FaultExecutionCancelled("claim_already_used");
        claim.applying = true;
        try {
          await install(kind, claim, trigger, signal);
          claim.installed.resolve();
        } catch (error) {
          claim.installed.reject(error);
          if (claim.changed && !(error instanceof FaultExecutionCancelled))
            throw error;
          if (rootClaim === claim) rootClaim = null;
          throw error instanceof FaultExecutionCancelled
            ? error
            : new FaultExecutionCancelled("not_applied");
        }
      },

      async affected({ callIdHash, direction, channelIdHash }, context) {
        const { claimId, signal } = context;
        const claim = claimOf(claimId);
        const ended = Promise.withResolvers();
        ended.promise.catch(() => {}); // Also when it is not waiting.
        const end = () => ended.reject(new Error("observation_ended"));
        signal.addEventListener("abort", end, { once: true });
        if (signal.aborted) end();
        try {
          await Promise.race([claim.installed.promise, ended.promise]);
          for (;;) {
            const affectedPackets = await Promise.race([
              readCounter(claim, KINDS[kind].family),
              ended.promise,
            ]);
            const atMs = clock.now();
            if (affectedPackets >= required)
              return {
                callIdHash,
                kind,
                direction,
                channelIdHash,
                affectedPackets,
                atMs,
              };
            const next = Promise.withResolvers();
            const disarm = clock.at(atMs + POLL_MS, next.resolve);
            try {
              await Promise.race([next.promise, ended.promise]);
            } finally {
              disarm();
            }
          }
        } finally {
          signal.removeEventListener("abort", end);
        }
      },

      async remove(_trigger, { claimId }) {
        return removeClaim(claimOf(claimId));
      },
    });
  }

  return Object.freeze(
    Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, control(kind)])),
  );
}
