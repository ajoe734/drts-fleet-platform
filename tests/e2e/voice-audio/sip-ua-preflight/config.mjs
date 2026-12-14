import { lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  ASTERISK_PILOT_CUSTOM_MODULES,
  ASTERISK_REQUIRED_MODULES,
} from "../../../../infra/gcp/voice-pbx/lib/constants.ts";

const prefix = "opt/drts-pbx";
const daemon = `${prefix}/sbin/asterisk`;
const lib = `${prefix}/lib`;
const libraryLinks = {
  "libasteriskpj.so": "libasteriskpj.so.2",
  "libasteriskssl.so": "libasteriskssl.so.1",
  "libsrtp2.so": "libsrtp2.so.1",
};
const moduleDir = `${lib}/asterisk/modules`;
const modules = [
  ...ASTERISK_REQUIRED_MODULES,
  ...ASTERISK_PILOT_CUSTOM_MODULES,
  "res_timing_timerfd.so",
].sort();

const directories = {
  astetcdir: "etc",
  astmoddir: moduleDir,
  astsbindir: `${prefix}/sbin`,
  astcachedir: "cache",
  astvarlibdir: "var",
  astdatadir: "data",
  astkeydir: "data",
  astagidir: "agi-bin",
  astdbdir: "db",
  astspooldir: "spool",
  astrundir: "run",
  astlogdir: "log",
};

// The runner owns the root. Never normalize an ambiguous path into an
// accepted one or interpolate arbitrary input into a configuration line.
export function generateConfig(root) {
  if (
    typeof root !== "string" ||
    !/^\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+$/.test(root) ||
    root.split("/").some((part) => part === "." || part === "..") ||
    `${root}/run/asterisk.ctl`.length >= 108
  ) {
    throw new Error("Invalid private staging path");
  }

  const paths = Object.entries(directories)
    .map(([key, dir]) => `${key} => ${root}/${dir}`)
    .join("\n");
  return {
    root,
    requiredFiles: [
      daemon,
      `${prefix}/share/drts-build.json`,
      ...Object.values(libraryLinks).map((name) => `${lib}/${name}`),
      ...modules.map((name) => `${moduleDir}/${name}`),
    ],
    libraryLinks: Object.fromEntries(
      Object.entries(libraryLinks).map(([name, target]) => [
        `${lib}/${name}`,
        target,
      ]),
    ),
    createDirectories: [
      ...new Set(
        Object.values(directories).filter((dir) => !dir.startsWith("opt/")),
      ),
      "data/keys",
    ],
    directoryMode: 0o700,
    fileMode: 0o600,
    runnerOnly: {
      file: "etc/ari.conf",
      section: "media-spike",
      key: "password",
      env: "VOICE_SPIKE_ARI_PASSWORD",
    },
    templates: {
      "etc/asterisk.conf": `[directories]
${paths}

[options]
execincludes=no
`,
      "etc/modules.conf": "[modules]\nautoload=yes\n",
      "etc/pjsip.conf": `[spike-transport]
type=transport
protocol=udp
bind=127.0.0.1:15060

[spike-endpoint]
type=endpoint
transport=spike-transport
context=sip-ua-spike
disallow=all
allow=ulaw
direct_media=no
media_encryption=no
media_address=127.0.0.1
bind_rtp_to_media_address=yes

[spike-identify]
type=identify
endpoint=spike-endpoint
match=127.0.0.1/32
`,
      "etc/extensions.conf": `[sip-ua-spike]
exten => media-spike,1,Stasis(media-spike,caller)
 same => n,Hangup()
`,
      "etc/rtp.conf": "[general]\nrtpstart=16010\nrtpend=16019\n",
      "etc/http.conf": `[general]
enabled=yes
bindaddr=127.0.0.1
bindport=18088
`,
      "etc/ari.conf": `[general]
enabled=yes
[media-spike]
type=user
read_only=no
`,
    },
  };
}

// Validate only the pre-credential plan, before the runner creates any
// writable directories. Never open a config, load an ELF or read the env.
export function validateConfig(root, plan) {
  const expected = generateConfig(root);
  if (!isDeepStrictEqual(plan, expected)) {
    throw new Error("Unexpected SIP spike configuration");
  }

  const stage = lstatSync(root);
  if (
    !stage.isDirectory() ||
    (stage.mode & 0o777) !== expected.directoryMode ||
    realpathSync(root) !== root ||
    !isDeepStrictEqual(readdirSync(root), ["opt"])
  ) {
    throw new Error("Expected private staging with only the unpacked package");
  }

  for (const dir of [
    "opt",
    prefix,
    `${prefix}/sbin`,
    `${prefix}/share`,
    lib,
    `${lib}/asterisk`,
    moduleDir,
  ]) {
    if (!lstatSync(`${root}/${dir}`).isDirectory()) {
      throw new Error("Invalid package directory");
    }
  }
  if (!isDeepStrictEqual(readdirSync(`${root}/${moduleDir}`).sort(), modules)) {
    throw new Error("Unexpected autoload module set");
  }
  for (const file of expected.requiredFiles) {
    const stat = lstatSync(`${root}/${file}`);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size === 0 ||
      (file === daemon && !(stat.mode & 0o100))
    ) {
      throw new Error(`Invalid required package file: ${file}`);
    }
  }
  const libraryEntries = [
    "asterisk",
    ...Object.keys(libraryLinks),
    ...Object.values(libraryLinks),
  ].sort();
  if (
    !isDeepStrictEqual(readdirSync(`${root}/${lib}`).sort(), libraryEntries)
  ) {
    throw new Error("Unexpected private library set");
  }
  for (const [file, target] of Object.entries(expected.libraryLinks)) {
    if (readlinkSync(`${root}/${file}`) !== target) {
      throw new Error("Invalid private library link");
    }
  }
  return expected;
}
