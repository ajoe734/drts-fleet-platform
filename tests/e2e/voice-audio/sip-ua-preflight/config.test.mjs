import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { generateConfig, validateConfig } from "./config.mjs";

const prefix = "opt/drts-pbx";
const moduleDir = `${prefix}/lib/asterisk/modules`;

// Only package layout is simulated. There are no binaries or credentials.
function stage(t) {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), "sip-preflight-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "stage");
  mkdirSync(root, { mode: 0o700 });
  const plan = generateConfig(root);
  for (const file of plan.requiredFiles) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "fixture", { flag: "wx", mode: 0o755 });
  }
  for (const [file, target] of Object.entries(plan.libraryLinks)) {
    symlinkSync(target, join(root, file));
  }
  return { root, parent, plan };
}

test("replays a JSON plan against the private stage without creating any output", (t) => {
  const { root, plan } = stage(t);
  const before = readdirSync(root, { recursive: true });
  const checked = validateConfig(root, JSON.parse(JSON.stringify(plan)));
  assert.deepEqual(checked, plan);
  assert.deepEqual(generateConfig(root), plan);
  assert.deepEqual(readdirSync(root, { recursive: true }), before);
  assert.deepEqual(Object.keys(checked.templates).sort(), [
    "etc/ari.conf",
    "etc/asterisk.conf",
    "etc/extensions.conf",
    "etc/http.conf",
    "etc/modules.conf",
    "etc/pjsip.conf",
    "etc/rtp.conf",
  ]);
  const master = checked.templates["etc/asterisk.conf"];
  assert.ok(master.startsWith("[directories]\n"));
  assert.ok(master.includes(`astmoddir => ${root}/${moduleDir}\n`));
  for (const key of ["etc", "run", "log", "spool", "db"]) {
    assert.ok(master.includes(`ast${key}dir => ${root}/${key}\n`));
    assert.ok(checked.createDirectories.includes(key));
  }
  assert.equal(checked.directoryMode, 0o700);
  assert.equal(
    checked.templates["etc/modules.conf"],
    "[modules]\nautoload=yes\n",
  );
  const paths = [
    ...plan.requiredFiles,
    ...Object.keys(plan.libraryLinks),
  ].sort();
  assert.equal(paths.length, 53);
  // The #3866 archive predates these four modules. Every other path must still
  // equal its sorted non-directory members outside share/licenses.
  const added = [
    "bridge_holding.so",
    "func_callerid.so",
    "res_ari_asterisk.so",
    "res_pjsip_caller_id.so",
  ].map((name) => `${moduleDir}/${name}`);
  const original = paths.filter((path) => !added.includes(path));
  assert.equal(original.length, 49);
  assert.equal(
    createHash("sha256")
      .update(original.join("\n") + "\n")
      .digest("hex"),
    "2c9e38e0ef60114623d79d89ac56312f538515def31da23044900c970a039d11",
  );
});

test("routes only the PCMU loopback caller to the peer's Stasis app", (t) => {
  const { root, plan } = stage(t);
  const { templates } = validateConfig(root, plan);
  const sip = templates["etc/pjsip.conf"];
  assert.ok(
    sip.includes("type=transport\nprotocol=udp\nbind=127.0.0.1:15060\n"),
  );
  assert.ok(sip.includes("transport=spike-transport\ncontext=sip-ua-spike\n"));
  assert.ok(
    sip.includes(
      "disallow=all\nallow=ulaw\ndirect_media=no\nmedia_encryption=no\n",
    ),
  );
  assert.ok(
    sip.includes("media_address=127.0.0.1\nbind_rtp_to_media_address=yes\n"),
  );
  assert.ok(
    sip.endsWith(
      "type=identify\nendpoint=spike-endpoint\nmatch=127.0.0.1/32\n",
    ),
  );
  assert.equal(
    templates["etc/extensions.conf"],
    "[sip-ua-spike]\nexten => media-spike,1,Stasis(media-spike,caller)\n same => n,Hangup()\n",
  );
  assert.equal(
    templates["etc/rtp.conf"],
    "[general]\nrtpstart=16010\nrtpend=16019\n",
  );
  assert.equal(
    templates["etc/http.conf"],
    "[general]\nenabled=yes\nbindaddr=127.0.0.1\nbindport=18088\n",
  );
});

test("leaves ARI password provisioning to the runner and never echoes injected text", (t) => {
  const { root, plan } = stage(t);
  const checked = validateConfig(root, plan);
  assert.equal(checked.fileMode, 0o600);
  assert.deepEqual(checked.runnerOnly, {
    file: "etc/ari.conf",
    section: "media-spike",
    key: "password",
    env: "VOICE_SPIKE_ARI_PASSWORD",
  });
  assert.equal(
    checked.templates["etc/ari.conf"],
    "[general]\nenabled=yes\n[media-spike]\ntype=user\nread_only=no\n",
  );
  plan.templates["etc/ari.conf"] += "password=synthetic-rejection-marker\n";
  assert.throws(() => validateConfig(root, plan), {
    message: "Unexpected SIP spike configuration",
  });
});

test("rejects address, port, codec, context, Stasis and autoload changes", (t) => {
  const { root, plan } = stage(t);
  for (const [file, from, to] of [
    ["pjsip", "127.0.0.1:15060", "0.0.0.0:15060"],
    ["pjsip", "15060", "15061"],
    ["pjsip", "protocol=udp", "protocol=tcp"],
    ["pjsip", "127.0.0.1/32", "127.0.0.1/8"],
    ["pjsip", "media_address=127.0.0.1", "media_address=192.0.2.1"],
    ["pjsip", "bind_rtp_to_media_address=yes", "bind_rtp_to_media_address=no"],
    ["pjsip", "allow=ulaw", "allow=alaw"],
    ["pjsip", "direct_media=no", "direct_media=yes"],
    ["pjsip", "context=sip-ua-spike", "context=default"],
    ["pjsip", "endpoint=spike-endpoint", "endpoint=other"],
    ["http", "127.0.0.1", "::"],
    ["http", "18088", "8088"],
    ["ari", "[media-spike]", "[other]"],
    ["ari", "read_only=no", "read_only=yes"],
    ["extensions", "media-spike,1", "other,1"],
    ["extensions", "Stasis(media-spike,caller)", "Stasis(other,caller)"],
    ["extensions", ",caller)", ",peer)"],
    ["extensions", "Hangup()", "Playback(sample)"],
    ["rtp", "16010", "16000"],
    ["rtp", "16019", "16020"],
    ["rtp", "16019", "16009"],
    ["modules", "autoload=yes", "autoload=no"],
    ["asterisk", `${root}/db`, `${root}/../db`],
    ["asterisk", `${root}/${moduleDir}`, "/usr/lib/asterisk/modules"],
  ]) {
    const changed = structuredClone(plan);
    const key = `etc/${file}.conf`;
    changed.templates[key] = changed.templates[key].replace(from, to);
    assert.throws(
      () => validateConfig(root, changed),
      /Unexpected SIP spike configuration/,
      from,
    );
  }
});

test("rejects duplicate directives, extra transports, includes and additional routes", (t) => {
  const { root, plan } = stage(t);
  for (const [file, extra] of [
    ["http", "bindaddr=0.0.0.0"],
    ["pjsip", "[extra]\ntype=transport\nprotocol=tcp\nbind=0.0.0.0"],
    ["modules", "load => /other/module.so"],
    ["extensions", "#include other.conf"],
    ["extensions", "exten => _X.,1,Hangup()"],
  ]) {
    const changed = structuredClone(plan);
    changed.templates[`etc/${file}.conf`] += extra + "\n";
    assert.throws(
      () => validateConfig(root, changed),
      /Unexpected SIP spike configuration/,
    );
  }
});

test("requires all templates, paths, modes and the fixed runtime interface", (t) => {
  const { root, plan } = stage(t);
  for (const mutate of [
    (p) => delete p.templates["etc/rtp.conf"],
    (p) => (p.templates["../ari.conf"] = ""),
    (p) => p.createDirectories.push("../other"),
    (p) => p.requiredFiles.pop(),
    (p) => (p.directoryMode = 0o755),
    (p) => (p.fileMode = 0o644),
    (p) => (p.runnerOnly.env = "OTHER"),
    (p) => (p.runnerOnly.value = "synthetic"),
    (p) => (p.runnerOnly.file = "/etc/asterisk/ari.conf"),
  ]) {
    const changed = structuredClone(plan);
    mutate(changed);
    assert.throws(
      () => validateConfig(root, changed),
      /Unexpected SIP spike configuration/,
    );
  }
  assert.throws(
    () => validateConfig(root, generateConfig(root + "-other")),
    /Unexpected SIP spike configuration/,
  );
});

test("rejects ambiguous, escaping, injected or truncated staging paths", () => {
  for (const root of [
    undefined,
    "",
    "/",
    "relative",
    "/run/../etc",
    "/run/.",
    "/a//b",
    "/a/",
    "/a\\b",
    "/a\0b",
    "/a;b",
    "/a\n[options]",
    "/a\r",
    "/a b",
    "/a#b",
    "/" + "x".repeat(108),
  ]) {
    assert.throws(() => generateConfig(root), /Invalid private staging path/);
  }
});

test("checks every actual module even when the plan still declares it", (t) => {
  const { root, parent, plan } = stage(t);
  const dir = join(root, moduleDir);
  const files = readdirSync(dir);
  assert.equal(files.length, 45);
  for (const name of files) {
    const file = join(dir, name);
    const removed = join(parent, "removed");
    renameSync(file, removed);
    assert.throws(
      () => validateConfig(root, plan),
      /autoload module set/,
      name,
    );
    renameSync(removed, file);
  }
  writeFileSync(join(dir, "extra.so"), "fixture");
  assert.throws(() => validateConfig(root, plan), /autoload module set/);
});

test("rejects empty, symlinked and hard-linked module replacements", (t) => {
  const { root, parent, plan } = stage(t);
  const file = join(root, moduleDir, "res_timing_timerfd.so");
  const other = join(parent, "other");
  renameSync(file, other);
  for (const create of [
    () => writeFileSync(file, ""),
    () => symlinkSync(other, file),
    () => linkSync(other, file),
  ]) {
    create();
    assert.throws(
      () => validateConfig(root, plan),
      /Invalid required package file/,
    );
    unlinkSync(file);
  }
});

test("rejects an aliased root, shared permissions and preexisting configuration", (t) => {
  const { root, parent, plan } = stage(t);
  const alias = join(parent, "alias");
  symlinkSync(root, alias);
  assert.throws(
    () => validateConfig(alias, generateConfig(alias)),
    /private staging/,
  );
  chmodSync(root, 0o755);
  assert.throws(() => validateConfig(root, plan), /private staging/);
  chmodSync(root, 0o700);
  symlinkSync(parent, join(root, "etc"));
  assert.throws(() => validateConfig(root, plan), /private staging/);
});

test("rejects redirected package directories and library links", (t) => {
  const { root, parent, plan } = stage(t);
  const link = join(root, prefix, "lib/libsrtp2.so");
  unlinkSync(link);
  symlinkSync("../../other", link);
  assert.throws(
    () => validateConfig(root, plan),
    /Invalid private library link/,
  );
  const dir = join(root, moduleDir);
  renameSync(dir, join(parent, "outside"));
  symlinkSync(join(parent, "outside"), dir);
  assert.throws(() => validateConfig(root, plan), /Invalid package directory/);
});

test("rejects a missing daemon, manifest or shared library", (t) => {
  const { root, parent, plan } = stage(t);
  for (const name of [
    "sbin/asterisk",
    "share/drts-build.json",
    "lib/libasteriskpj.so.2",
  ]) {
    const path = join(root, prefix, name);
    const removed = join(parent, "removed");
    renameSync(path, removed);
    assert.throws(() => validateConfig(root, plan), { code: "ENOENT" });
    renameSync(removed, path);
  }
});

test("refuses a non-executable daemon", (t) => {
  const { root, plan } = stage(t);
  const daemon = join(root, prefix, "sbin/asterisk");
  chmodSync(daemon, 0o644);
  assert.throws(
    () => validateConfig(root, plan),
    /Invalid required package file/,
  );
});

test("refuses unlisted library redirects", (t) => {
  const { root, parent, plan } = stage(t);
  symlinkSync(parent, join(root, prefix, "lib/unlisted.so"));
  assert.throws(
    () => validateConfig(root, plan),
    /Unexpected private library set/,
  );
});
