// Runs inside a network-none container. No credential or private key is written to /results.
const { createRequire } = require("node:module");
const requireRepo = createRequire("/repo/package.json");
requireRepo("tsx/cjs");
const { readFileSync, writeFileSync } = require("node:fs");
const { randomBytes, createHash } = require("node:crypto");
const { renderVoicePbxPilot } = requireRepo(
  "./infra/gcp/voice-pbx/lib/index.ts",
);
const { validVoicePbxPilotConfig } = requireRepo(
  "./infra/gcp/voice-pbx/fixtures/valid-pilot-config.ts",
);
const ENTITY_ID = "02:00:00:00:00:01";
const fileHash = (text) => createHash("sha256").update(text).digest("hex");
const [action, profile, stage, includeMode] = process.argv.slice(2);
const stateFile = "/tmp/pilot-node-state.json";

function render() {
  const config = structuredClone(validVoicePbxPilotConfig);
  if (profile === "ip-auth") {
    config.carrier.authMode = "ip-auth";
    delete config.carrier.registerUsername;
    delete config.carrier.registrarUri;
    delete config.secrets.sipDigestPassword;
  } else if (profile !== "register") throw Error("unknown profile");
  const result = renderVoicePbxPilot(config);
  if (!result.ok)
    throw Error(
      "render rejected: " + result.errors.map((e) => e.field).join(","),
    );
  const ariPassword = randomBytes(30).toString("hex");
  const sipPassword = randomBytes(30).toString("hex");
  for (const [name, raw] of Object.entries(result.files)) {
    if (!name.endsWith(".conf")) continue;
    const text = raw
      .replaceAll("${SECRET:ariPassword}", ariPassword)
      .replaceAll("${SECRET:sipDigestPassword}", sipPassword);
    if (text.includes("${SECRET:") || text.includes("{{"))
      throw Error("unresolved secret/token");
    writeFileSync(`${stage}/etc/${name}`, text, { mode: 0o600 });
  }
  const nodeFile = result.files["asterisk-node-options.conf"];
  const match = /^systemname\s*=\s*(drts-pbx-[0-9a-f]{10})\s*$/m.exec(nodeFile);
  if (!match || !nodeFile.includes("[options](+)"))
    throw Error("missing node options");
  const main = `${stage}/etc/asterisk.conf`;
  const old = readFileSync(main, "utf8");
  if (old.split("execincludes=no\n").length !== 2 || !old.includes("[options]"))
    throw Error("unexpected main config");
  const include = `${includeMode === "relative" ? "" : `${stage}/etc/`}asterisk-node-options.conf`;
  if (!["absolute", "relative"].includes(includeMode))
    throw Error("invalid include mode");
  // Insert inside the active options section, rather than after the next category.
  writeFileSync(
    main,
    old.replace(
      "execincludes=no\n",
      `execincludes=no\nentityid=${ENTITY_ID}\n#include ${include}\n`,
    ),
  );
  const effective = readFileSync(main, "utf8");
  if (
    !effective.includes(`#include ${include}\n`) ||
    !readFileSync(`${stage}/etc/asterisk-node-options.conf`, "utf8").includes(
      match[1],
    )
  )
    throw Error("include preflight failed");
  writeFileSync(
    stateFile,
    JSON.stringify({
      username: config.ariUsername,
      ariPassword,
      port: config.ariBindPort,
      node: match[1],
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    `/results/${profile}-${includeMode}-render.json`,
    JSON.stringify(
      {
        profile,
        includeMode,
        node: match[1],
        entityId: ENTITY_ID,
        generatedHashes: Object.fromEntries(
          Object.entries(result.files).map(([name, value]) => [
            name,
            fileHash(value),
          ]),
        ),
      },
      null,
      2,
    ),
  );
}

async function check() {
  const { username, ariPassword, port, node } = JSON.parse(
    readFileSync(stateFile, "utf8"),
  );
  const headers = {
    authorization:
      "Basic " + Buffer.from(username + ":" + ariPassword).toString("base64"),
  };
  async function get(path) {
    const res = await fetch(`http://127.0.0.1:${port}/ari/${path}`, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (res.status !== 200)
      throw Error(`private ARI ${path}: HTTP ${res.status}`);
    return res.json();
  }
  const [info, channels, bridges] = await Promise.all([
    get("asterisk/info"),
    get("channels"),
    get("bridges"),
  ]);
  const endpoint = readFileSync("/tmp/pilot-endpoint", "utf8");
  const transports = readFileSync("/tmp/pilot-transports", "utf8");
  const dialplan = readFileSync("/tmp/pilot-dialplan", "utf8");
  const registrations = readFileSync("/tmp/pilot-registrations", "utf8");
  const checks = {
    ariName: info.config.name === node,
    ariEntityId: info.system.entity_id === ENTITY_ID,
    version22: info.system.version.startsWith("22.12.0"),
    noChannels: channels.length === 0,
    noBridges: bridges.length === 0,
    trunk: /Endpoint:\s+carrier-trunk/.test(endpoint),
    tls: /transport-carrier\s+tls\s/.test(transports),
    dialplan: dialplan.includes("Stasis(drts-voice,${EXTEN},${CALLERID(num)})"),
    sdes: /media_encryption\s*:\s*sdes/.test(endpoint),
    dtmf: /dtmf_mode\s*:\s*rfc4733/.test(endpoint),
    registration:
      /carrier-registration\//.test(registrations) === (profile === "register"),
    contactRoute:
      dialplan.includes("drts-pilot-test") === (profile === "register"),
  };
  writeFileSync(
    `/results/${profile}-checks.json`,
    JSON.stringify(
      {
        profile,
        checks,
        version: info.system.version,
        name: info.config.name,
        entityId: info.system.entity_id,
        channels: channels.length,
        bridges: bridges.length,
      },
      null,
      2,
    ),
  );
  if (Object.values(checks).some((value) => !value))
    throw Error(
      "PBX check failed: " +
        Object.keys(checks)
          .filter((key) => !checks[key])
          .join(","),
    );
  console.log(profile + ": " + Object.keys(checks).length + " checks passed");
}

if (action === "render") render();
else if (action === "check")
  check().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
else throw Error("unknown action");
