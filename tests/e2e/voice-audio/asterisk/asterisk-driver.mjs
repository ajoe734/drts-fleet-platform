// Controlled isolated Asterisk driver for VOICE-E2E-ASTERISK-001-DEV-14.
// Implements the `runtime.md` Request contract (`spawn` and `probePreStart`)
// using only caller-injected process/command/clock adapters and paths/targets
// derived from `sip-ua-preflight/config.mjs` (`generateConfig`).
//
// This module never imports `readiness.mjs` or `PINS`, never spawns a process
// on import, and never decides version/module/timing pass or fail itself — it
// only collects and parses CLI evidence into `readiness.mjs`'s `preStart` shape.
// See README.md for the exact Asterisk 22.12.0 source citations and hosted gaps.

import {
  check,
  commitSha,
  EvidenceError,
  hash,
  oneOf,
  positive,
  shape,
} from "../evidence/format.mjs";
import { generateConfig } from "../sip-ua-preflight/config.mjs";

const ISOLATED_HOSTED = "isolated_hosted";
const DEFAULT_COMMAND_TIMEOUT_MS = 2000;
const DEFAULT_TIMING_TEST_TIMEOUT_MS = 5000;

// Explicit mapping from Asterisk 22.12.0 `ast_timing_interface.name` values
// printed by `main/timing.c:239` to their module filenames.
// Sources (tag 22.12.0):
// - res/res_timing_timerfd.c:54-56 -> "timerfd"
// - res/res_timing_pthread.c:56-58 -> "pthread"
// - res/res_timing_dahdi.c:56-58   -> "DAHDI"
// - res/res_timing_kqueue.c:61-63  -> "kqueue"
const TIMING_INTERFACE_TO_MODULE = Object.freeze({
  timerfd: "res_timing_timerfd.so",
  pthread: "res_timing_pthread.so",
  DAHDI: "res_timing_dahdi.so",
  kqueue: "res_timing_kqueue.so",
});

// Every start of the binary, remote CLI clients included, prints this to stdout
// before its logger is up when the host has only a loopback interface, as an
// isolated run does (main/utils.c, ast_set_default_eid).
const NO_ETHERNET_NOTICE =
  "No ethernet interface found for seeding global EID. You will have to set it manually.\n";

const BINDABLE_TRANSPORT_TYPES = new Set(["udp", "tcp", "tls"]);

// Module-level so a raw child process (including one already stopped via
// SIGTERM) cannot be reused when a later round/staging creates a fresh driver
// instance. `spawnedHandles` stays per-driver so handles from driver A remain
// `unknown_process_handle` to driver B's `probePreStart`.
const usedRawProcesses = new WeakSet();

const fn = (value, path) =>
  check(typeof value === "function", path, "expected_function");

const configShape = shape(
  {
    stagingRoot: (value, path) =>
      check(typeof value === "string" && value.length > 0, path, "invalid_str"),
    spawnProcess: fn,
    runCommand: fn,
    clock(value, path) {
      check(
        value !== null && typeof value === "object",
        path,
        "expected_object",
      );
      fn(value.now, `${path}.now`);
      fn(value.sleep, `${path}.sleep`);
    },
  },
  {
    commandTimeoutMs: positive,
    timingTestTimeoutMs: positive,
    pollIntervalMs: positive,
    stopGraceMs: positive,
  },
);

const authorizedIdentityShape = shape({
  environment: oneOf(ISOLATED_HOSTED),
  runNamespaceHash: hash,
  candidateSha: commitSha,
});

function parseIniSections(text) {
  const sections = new Map();
  let current = null;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith(";")) continue;
    const sectionMatch = /^\[([^\]]+)\]$/u.exec(line);
    if (sectionMatch) {
      current = new Map();
      sections.set(sectionMatch[1].trim(), current);
      continue;
    }
    if (!current) continue;
    const extenMatch = /^exten\s*=>\s*([^,\s]+)\s*,/u.exec(line);
    if (extenMatch) {
      const list = current.get("exten") ?? [];
      list.push(extenMatch[1]);
      current.set("exten", list);
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_]+)\s*(?:=>|=)\s*(.+)$/u.exec(line);
    if (kvMatch) {
      current.set(kvMatch[1].trim(), kvMatch[2].trim());
    }
  }
  return sections;
}

function deriveStagingSpec(stagingRoot) {
  const plan = generateConfig(stagingRoot);
  const root = plan.root;

  const daemonRel = plan.requiredFiles.find((file) =>
    file.endsWith("/sbin/asterisk"),
  );
  check(
    typeof daemonRel === "string",
    "asteriskDriver.staging",
    "missing_daemon",
  );

  const libraryLinkPath = Object.keys(plan.libraryLinks)[0];
  check(
    typeof libraryLinkPath === "string",
    "asteriskDriver.staging",
    "missing_library_dir",
  );
  const libRel = libraryLinkPath.slice(0, libraryLinkPath.lastIndexOf("/"));

  const asteriskConfRel = "etc/asterisk.conf";
  const asteriskConfText = plan.templates[asteriskConfRel];
  check(
    typeof asteriskConfText === "string",
    "asteriskDriver.staging",
    "missing_asterisk_conf",
  );
  const astConf = parseIniSections(asteriskConfText);
  const runDir = astConf.get("directories")?.get("astrundir");
  check(
    typeof runDir === "string" && runDir.startsWith(`${root}/`),
    "asteriskDriver.staging",
    "invalid_astrundir",
  );

  const pjsipText = plan.templates["etc/pjsip.conf"];
  check(
    typeof pjsipText === "string",
    "asteriskDriver.staging",
    "missing_pjsip_conf",
  );
  const pjsipSections = parseIniSections(pjsipText);
  let transportSpec = null;
  let endpointSpec = null;
  for (const [name, fields] of pjsipSections.entries()) {
    const type = fields.get("type");
    if (type === "transport" && transportSpec === null) {
      transportSpec = {
        name,
        protocol: fields.get("protocol"),
        bind: fields.get("bind"),
      };
    } else if (type === "endpoint" && endpointSpec === null) {
      endpointSpec = {
        name,
        transport: fields.get("transport"),
        context: fields.get("context"),
      };
    }
  }
  check(
    transportSpec?.protocol && transportSpec?.bind,
    "asteriskDriver.staging",
    "missing_pjsip_transport",
  );
  check(
    endpointSpec?.transport && endpointSpec?.context,
    "asteriskDriver.staging",
    "missing_pjsip_endpoint",
  );

  const extensionsText = plan.templates["etc/extensions.conf"];
  check(
    typeof extensionsText === "string",
    "asteriskDriver.staging",
    "missing_extensions_conf",
  );
  const extSections = parseIniSections(extensionsText);
  const contextFields = extSections.get(endpointSpec.context);
  const extension = contextFields?.get("exten")?.[0];
  check(
    typeof extension === "string" && extension.length > 0,
    "asteriskDriver.staging",
    "missing_dialplan_extension",
  );

  return Object.freeze({
    root,
    daemonPath: `${root}/${daemonRel}`,
    libraryDir: `${root}/${libRel}`,
    asteriskConfPath: `${root}/${asteriskConfRel}`,
    controlSocketPath: `${runDir}/asterisk.ctl`,
    transport: Object.freeze(transportSpec),
    endpoint: Object.freeze(endpointSpec),
    dialplan: Object.freeze({
      context: endpointSpec.context,
      extension,
    }),
  });
}

function hasValidBoundPort(bindAddress) {
  const match = /^(?:\[[^\]]+\]|[^:\s]+):(\d+)$/u.exec(bindAddress);
  if (!match) return false;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

// Source: Asterisk 22.12.0 main/asterisk.c:2361-2380 (handle_version)
function parseCoreVersion(stdout) {
  if (!stdout.endsWith("\n")) return null;
  const lines = stdout
    .slice(0, -1)
    .split("\n")
    .filter((line) => line.trim() !== "");
  if (lines.length !== 1) return null;
  const match =
    /^Asterisk (\S+) built by .+ @ .+ on a .+ running .+ on .+$/u.exec(
      lines[0].trim(),
    );
  return match ? match[1] : null;
}

// Sources: Asterisk 22.12.0 main/cli.c:897-914, 1011-1049 (handle_modlist,
// modlist_modentry) and main/loader.c:2801-2829, 2927-2937 (status and
// support_level_map).
function parseModuleShow(stdout) {
  if (!stdout.endsWith("\n")) return null;
  const lines = stdout.slice(0, -1).split("\n");
  if (lines.length < 2) return null;
  if (
    !/^Module\s+Description\s+Use Count\s+Status\s+Support Level$/u.test(
      lines[0],
    )
  ) {
    return null;
  }
  const footerMatch = /^(\d+) modules loaded$/u.exec(lines[lines.length - 1]);
  if (!footerMatch) return null;
  const expectedCount = Number(footerMatch[1]);
  const rows = lines.slice(1, -1);
  if (rows.length !== expectedCount) return null;

  const seen = new Set();
  const running = [];
  for (const row of rows) {
    const match =
      /^([A-Za-z0-9_.-]+)\s+(?:.*?\s+)?(\d+)\s+(Running|Not Running)\s+(core|extended|deprecated|unknown)$/u.exec(
        row,
      );
    if (!match) return null;
    const [, name, , status] = match;
    if (seen.has(name)) return null;
    seen.add(name);
    if (status === "Running") {
      running.push(name);
    }
  }
  return running.sort();
}

// Sources: Asterisk 22.12.0 res/res_pjsip/config_transport.c:816-850,
// 1011-1023, 1714-1757 and res/res_pjsip/pjsip_cli.c:188-216.
// Note: `cli_print_body` prints `state->host` stored by `transport_apply`,
// which is populated only after PJSIP bind succeeds — it does not independently
// inspect OS socket tables (documented as a hosted gap in README.md).
function parsePjsipTransports(stdout, expected) {
  if (!stdout.endsWith("\n")) return null;
  if (stdout.includes("No objects found.")) return null;

  const nonEmpty = stdout.split("\n").filter((line) => line.trim() !== "");
  if (nonEmpty.length < 4) return null;
  if (
    !/^Transport:\s+<TransportId\.+>\s+<Type>\s+<cos>\s+<tos>\s+<BindAddress\.+>$/u.test(
      nonEmpty[0],
    )
  ) {
    return null;
  }
  if (!/^={20,}$/u.test(nonEmpty[1])) return null;
  const footerMatch = /^Objects found:\s+(\d+)$/u.exec(
    nonEmpty[nonEmpty.length - 1],
  );
  if (!footerMatch) return null;
  const reportedCount = Number(footerMatch[1]);
  const bodyLines = nonEmpty.slice(2, -1);
  if (reportedCount <= 0 || bodyLines.length !== reportedCount) return null;

  let matched = null;
  for (const line of bodyLines) {
    const match =
      /^Transport:\s+(\S+)\s+(udp|tcp|tls|ws|wss|Unknown)\s+(\d+)\s+(\d+)\s+(\S+)$/u.exec(
        line,
      );
    if (!match) return null;
    const [, id, type, , , bindAddress] = match;
    if (id === expected.name) {
      if (matched !== null) return null;
      matched = { id, type, bindAddress };
    }
  }
  if (!matched) return null;
  if (
    matched.type !== expected.protocol ||
    !BINDABLE_TRANSPORT_TYPES.has(matched.type)
  ) {
    return null;
  }
  if (
    matched.bindAddress !== expected.bind ||
    !hasValidBoundPort(matched.bindAddress)
  ) {
    return null;
  }
  return { transport: matched.id, transportBound: true };
}

// Sources: Asterisk 22.12.0 res/res_pjsip/pjsip_cli.c:152 (`context.recurse = 1`),
// res/res_pjsip/pjsip_configuration.c:2106-2197 (`cli_endpoint_print_header`),
// res/res_pjsip/config_auth.c:660-673 (`I/OAuth`),
// res/res_pjsip/location.c:1095-1108, 1165-1189 (`Contact`, `Aor`),
// res/res_pjsip/config_transport.c:1714-1727 (`Transport`),
// res/res_pjsip_endpoint_identifier_ip.c:854-879 (`Identify`, `Match`),
// channels/pjsip/cli_commands.c:247-269 (`Channel`, `Exten`), and
// res/res_pjsip/pjsip_cli.c:36-83, 188-236.
const PJSIP_ENDPOINT_CHILD_HEADER_PATTERNS = Object.freeze([
  /^\s*I\/OAuth:\s+<AuthId\/UserName\.+>$/u,
  /^\s*Aor:\s+<Aor\.+>\s+<MaxContact>$/u,
  /^\s*Contact:\s+<Aor\/ContactUri\.+>\s+<Hash\.+>\s+<Status>\s+<RTT\(ms\)\.+>$/u,
  /^\s*Transport:\s+<TransportId\.+>\s+<Type>\s+<cos>\s+<tos>\s+<BindAddress\.+>$/u,
  /^\s*Identify:\s+<Identify\/Endpoint\.+>$/u,
  /^\s*Match:\s+<criteria\.+>$/u,
  /^\s*Channel:\s+<ChannelId\.+>\s+<State\.+>\s+<Time\.+>$/u,
  /^\s*Exten:\s+<DialedExten\.+>\s+CLCID:\s+<ConnectedLineCID\.+>$/u,
]);

function parsePjsipEndpoint(stdout, expected) {
  if (!stdout.endsWith("\n\n")) return null;
  if (
    stdout.includes("Unable to find object") ||
    stdout.includes("No object specified.")
  ) {
    return null;
  }

  const nonEmpty = stdout.split("\n").filter((line) => line.trim() !== "");
  if (nonEmpty.length < 6) return null;
  if (
    !/^\s*Endpoint:\s+<Endpoint\/CID\.+>\s+<State\.+>\s+<Channels\.+>$/u.test(
      nonEmpty[0],
    )
  ) {
    return null;
  }
  const sepIndex = nonEmpty.findIndex(
    (line, idx) => idx >= 1 && /^={20,}$/u.test(line),
  );
  if (sepIndex === -1 || sepIndex + 1 >= nonEmpty.length) return null;

  let nextPatternIndex = 0;
  for (let i = 1; i < sepIndex; i += 1) {
    let matchedAt = -1;
    for (
      let j = nextPatternIndex;
      j < PJSIP_ENDPOINT_CHILD_HEADER_PATTERNS.length;
      j += 1
    ) {
      if (PJSIP_ENDPOINT_CHILD_HEADER_PATTERNS[j].test(nonEmpty[i])) {
        matchedAt = j;
        break;
      }
    }
    if (matchedAt === -1) return null;
    nextPatternIndex = matchedAt + 1;
  }

  const endpointRowIndex = sepIndex + 1;
  const endpointRowMatch =
    /^\s*Endpoint:\s+(\S+)\s+(.*?)\s+(\d+\s+of\s+(?:\d+|inf))$/u.exec(
      nonEmpty[endpointRowIndex],
    );
  if (!endpointRowMatch) return null;
  const [, rawId, rawState] = endpointRowMatch;
  if (rawId !== expected.name && !rawId.startsWith(`${expected.name}/`)) {
    return null;
  }
  if (rawState.trim() === "" || rawState.trim() === "Invalid") return null;

  const paramHeaderIndex = nonEmpty.findIndex(
    (line, idx) =>
      idx > endpointRowIndex &&
      /^\s*ParameterName\s+:\s+ParameterValue$/u.test(line),
  );
  if (paramHeaderIndex === -1 || paramHeaderIndex + 1 >= nonEmpty.length) {
    return null;
  }
  if (!/^\s*={10,}$/u.test(nonEmpty[paramHeaderIndex + 1])) return null;

  const params = new Map();
  for (const line of nonEmpty.slice(paramHeaderIndex + 2)) {
    const kv = /^\s*([A-Za-z0-9_]+)\s*:\s*(.*)$/u.exec(line);
    if (!kv) return null;
    params.set(kv[1], kv[2].trim());
  }

  if (
    params.get("context") !== expected.context ||
    params.get("transport") !== expected.transport
  ) {
    return null;
  }
  return { endpoint: expected.name, endpointLoaded: true };
}

// Source: Asterisk 22.12.0 main/pbx.c:3833-4020, 4080-4142
// (print_ext, show_dialplan_helper_extension_output, show_dialplan_helper,
// handle_show_dialplan).
function parseDialplanShow(stdout, expected) {
  if (!stdout.endsWith("\n")) return null;
  if (stdout.includes("There is no existence of")) return null;

  const nonEmpty = stdout.split("\n").filter((line) => line.trim() !== "");
  if (nonEmpty.length < 3) return null;

  const contextMatch = /^\[ Context '([^']+)' created by '([^']+)' \]$/u.exec(
    nonEmpty[0],
  );
  if (!contextMatch || contextMatch[1] !== expected.context) return null;

  const footerMatch =
    /^-= (\d+) extensions? \((\d+) priorit(?:y|ies)\) in (\d+) contexts?\. =-$/u.exec(
      nonEmpty[nonEmpty.length - 1],
    );
  if (!footerMatch) return null;
  const footerExt = Number(footerMatch[1]);
  const footerPrio = Number(footerMatch[2]);
  const footerCtx = Number(footerMatch[3]);
  if (footerExt < 1 || footerPrio < 1 || footerCtx < 1) return null;

  let extCount = 0;
  let prioCount = 0;
  let currentExten = null;
  let foundTargetPriorityOne = false;

  for (const line of nonEmpty.slice(1, -1)) {
    if (line === "Autohints support enabled") continue;
    if (/^\s+(?:Include =>|Ignore pattern =>|Alt\. Switch =>)\s+/u.test(line)) {
      continue;
    }

    const hintMatch =
      /^\s*'([^']+)'(?:\s+\(CID match '[^']*'\))?\s*=>\s*hint:\s+.+\[[^\]]+\]$/u.exec(
        line,
      );
    if (hintMatch) {
      extCount += 1;
      prioCount += 1;
      currentExten = hintMatch[1];
      continue;
    }

    const extMatch =
      /^\s*'([^']+)'(?:\s+\(CID match '[^']*'\))?\s*=>\s*(\d+)\.\s+.+\[[^\]]+\]$/u.exec(
        line,
      );
    if (extMatch) {
      extCount += 1;
      prioCount += 1;
      currentExten = extMatch[1];
      if (currentExten === expected.extension && Number(extMatch[2]) === 1) {
        foundTargetPriorityOne = true;
      }
      continue;
    }

    const prioMatch = /^\s*(?:\[[^\]]+\]\s+)?(\d+)\.\s+.+\[[^\]]+\]$/u.exec(
      line,
    );
    if (prioMatch && currentExten !== null) {
      prioCount += 1;
      if (currentExten === expected.extension && Number(prioMatch[1]) === 1) {
        foundTargetPriorityOne = true;
      }
      continue;
    }

    return null;
  }

  if (extCount !== footerExt || prioCount !== footerPrio) return null;
  if (!foundTargetPriorityOne) return null;
  return {
    context: expected.context,
    extension: expected.extension,
    loaded: true,
  };
}

// Sources: Asterisk 22.12.0 main/timing.c:201-275 and res/res_timing_*.c.
function parseTimingTest(stdout) {
  if (!stdout.endsWith("\n")) return null;
  const nonEmpty = stdout.split("\n").filter((line) => line.trim() !== "");
  if (nonEmpty.length !== 3) return null;

  const rateMatch =
    /^Attempting to test a timer with (\d+) ticks per second\.$/u.exec(
      nonEmpty[0],
    );
  const ifaceMatch =
    /^Using the '([^']+)' timing module for this test\.$/u.exec(nonEmpty[1]);
  const resultMatch =
    /^It has been (\d+) milliseconds, and we got (\d+) timer ticks$/u.exec(
      nonEmpty[2],
    );
  if (!rateMatch || !ifaceMatch || !resultMatch) return null;

  const rate = Number(rateMatch[1]);
  const elapsedMs = Number(resultMatch[1]);
  const ticks = Number(resultMatch[2]);
  if (rate <= 0 || elapsedMs <= 0 || ticks <= 0) return null;

  const module = Object.hasOwn(TIMING_INTERFACE_TO_MODULE, ifaceMatch[1])
    ? TIMING_INTERFACE_TO_MODULE[ifaceMatch[1]]
    : null;
  return module ? { module } : null;
}

/**
 * Creates a controlled Asterisk driver matching `runtime.md`'s Request
 * contract (`spawn`, `probePreStart`, `now`, `sleep`, optional
 * `pollIntervalMs`, `stopGraceMs`). Importing this module spawns nothing.
 */
export function createAsteriskDriver(config) {
  configShape(config, "asteriskDriver");
  const {
    stagingRoot,
    spawnProcess,
    runCommand,
    clock,
    commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    timingTestTimeoutMs = DEFAULT_TIMING_TEST_TIMEOUT_MS,
    pollIntervalMs,
    stopGraceMs,
  } = config;

  const spec = deriveStagingSpec(stagingRoot);
  const spawnEnv = Object.freeze({ LD_LIBRARY_PATH: spec.libraryDir });
  const spawnedHandles = new WeakMap();

  async function runCli(cliCommand, timeoutMs) {
    // `-r` MUST precede `-s` per Asterisk 22.12.0 main/asterisk.c:3782-3789.
    const args = [
      "-C",
      spec.asteriskConfPath,
      "-r",
      "-s",
      spec.controlSocketPath,
      "-x",
      cliCommand,
    ];
    const timerAbort = new AbortController();
    const commandAbort = new AbortController();
    const expired = Symbol("expired");
    const began = clock.now();
    if (!Number.isFinite(began)) return { ok: false };

    let commandSettled = false;
    let settled;
    try {
      const commandPromise = Promise.resolve()
        .then(() =>
          runCommand(spec.daemonPath, args, {
            cwd: spec.root,
            env: { ...spawnEnv },
            timeoutMs,
            signal: commandAbort.signal,
          }),
        )
        .then(
          (value) => {
            commandSettled = true;
            return value;
          },
          (error) => {
            commandSettled = true;
            throw error;
          },
        );
      commandPromise.catch(() => {});

      const timerPromise = Promise.resolve(
        clock.sleep(timeoutMs, { signal: timerAbort.signal }),
      ).then(() => expired);
      timerPromise.catch(() => {});

      settled = await Promise.race([commandPromise, timerPromise]);
    } catch {
      return { ok: false };
    } finally {
      timerAbort.abort();
      if (!commandSettled) {
        commandAbort.abort();
      }
    }

    const ended = clock.now();
    if (settled === expired) return { ok: false };
    if (!Number.isFinite(ended) || ended < began) return { ok: false };
    const waitedMs = Math.ceil(ended - began);
    if (waitedMs > timeoutMs) return { ok: false };

    if (
      settled === null ||
      typeof settled !== "object" ||
      settled.timedOut === true ||
      settled.truncated === true ||
      settled.exitCode !== 0 ||
      settled.signal != null ||
      typeof settled.stdout !== "string"
    ) {
      return { ok: false };
    }
    const { stdout } = settled;
    return {
      ok: true,
      stdout: stdout.startsWith(NO_ETHERNET_NOTICE)
        ? stdout.slice(NO_ETHERNET_NOTICE.length)
        : stdout,
      waitedMs,
    };
  }

  function spawn(authorizedIdentity) {
    authorizedIdentityShape(
      authorizedIdentity,
      "asteriskDriver.authorizedIdentity",
    );
    const identity = {
      environment: authorizedIdentity.environment,
      runNamespaceHash: authorizedIdentity.runNamespaceHash,
      candidateSha: authorizedIdentity.candidateSha,
    };

    const rawChild = spawnProcess(
      spec.daemonPath,
      ["-f", "-C", spec.asteriskConfPath],
      {
        cwd: spec.root,
        env: { ...spawnEnv },
      },
    );
    check(
      rawChild !== null &&
        typeof rawChild === "object" &&
        typeof rawChild.once === "function" &&
        typeof rawChild.on === "function" &&
        typeof rawChild.removeListener === "function" &&
        typeof rawChild.kill === "function",
      "asteriskDriver.rawChild",
      "invalid_process_handle",
    );
    check(
      !usedRawProcesses.has(rawChild),
      "asteriskDriver.rawChild",
      "process_handle_reused",
    );
    usedRawProcesses.add(rawChild);

    const handle = Object.freeze({
      environment: identity.environment,
      runNamespaceHash: identity.runNamespaceHash,
      candidateSha: identity.candidateSha,
      get pid() {
        return rawChild.pid;
      },
      once: (event, listener) => rawChild.once(event, listener),
      on: (event, listener) => rawChild.on(event, listener),
      removeListener: (event, listener) =>
        rawChild.removeListener(event, listener),
      kill: (signal) => rawChild.kill(signal),
    });
    spawnedHandles.set(handle, identity);
    return handle;
  }

  async function probePreStart(child) {
    const meta = spawnedHandles.get(child);
    if (!meta) {
      throw new EvidenceError("asteriskDriver.child", "unknown_process_handle");
    }

    const versionRes = await runCli("core show version", commandTimeoutMs);
    if (!versionRes.ok) return undefined;
    const coreVersion = parseCoreVersion(versionRes.stdout);
    if (!coreVersion) return undefined;

    const moduleRes = await runCli("module show", commandTimeoutMs);
    if (!moduleRes.ok) return undefined;
    const moduleShow = parseModuleShow(moduleRes.stdout);
    if (!moduleShow) return undefined;

    const transportRes = await runCli(
      "pjsip show transports",
      commandTimeoutMs,
    );
    if (!transportRes.ok) return undefined;
    const transport = parsePjsipTransports(transportRes.stdout, spec.transport);
    if (!transport) return undefined;

    const endpointRes = await runCli(
      `pjsip show endpoint ${spec.endpoint.name}`,
      commandTimeoutMs,
    );
    if (!endpointRes.ok) return undefined;
    const endpoint = parsePjsipEndpoint(endpointRes.stdout, spec.endpoint);
    if (!endpoint) return undefined;

    const dialplanRes = await runCli(
      `dialplan show ${spec.dialplan.context}`,
      commandTimeoutMs,
    );
    if (!dialplanRes.ok) return undefined;
    const dialplan = parseDialplanShow(dialplanRes.stdout, spec.dialplan);
    if (!dialplan) return undefined;

    const timingRes = await runCli("timing test", timingTestTimeoutMs);
    if (!timingRes.ok) return undefined;
    const timing = parseTimingTest(timingRes.stdout);
    if (!timing) return undefined;

    return {
      runNamespaceHash: meta.runNamespaceHash,
      coreVersion,
      moduleShow,
      timingTest: {
        module: timing.module,
        timeoutMs: timingTestTimeoutMs,
        waitedMs: timingRes.waitedMs,
        timedOut: false,
        completedAtMs: timingRes.waitedMs,
        result: "success",
      },
      pjsip: {
        transport: transport.transport,
        transportBound: transport.transportBound,
        endpoint: endpoint.endpoint,
        endpointLoaded: endpoint.endpointLoaded,
      },
      dialplan,
    };
  }

  return {
    spawn,
    probePreStart,
    now: () => clock.now(),
    sleep: (ms) => clock.sleep(ms),
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
    ...(stopGraceMs !== undefined ? { stopGraceMs } : {}),
  };
}
