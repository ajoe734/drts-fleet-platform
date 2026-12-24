import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { applyConfig } from "./apply-config.mjs";
import { generateConfig } from "./config.mjs";

const name = "VOICE_SPIKE_ARI_PASSWORD";
const password = "synthetic-Marker_0.~+/=";
const initialPassword = process.env[name];
const realFs = { ...fs };
const cli = fileURLToPath(new URL("apply-config.mjs", import.meta.url));

function setPassword(t, value) {
  t.after(() => {
    if (initialPassword === undefined) delete process.env[name];
    else process.env[name] = initialPassword;
  });
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

// Only package layout is simulated. There are no binaries or credentials.
function stage(t) {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), "sip-apply-"));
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
  setPassword(t, password);
  return { root, parent, plan };
}

const list = (root) => readdirSync(root, { recursive: true }).sort();

// Replace one real filesystem call to reproduce a failure or a concurrent
// change between validation and the final write.
function intercept(t, method, replacement) {
  const original = realFs[method];
  fs[method] = (...args) => replacement(original, ...args);
  syncBuiltinESMExports();
  t.after(() => {
    fs[method] = original;
    syncBuiltinESMExports();
  });
}

function rejects(root, message) {
  let error;
  try {
    applyConfig(root);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof Error, "Expected a rejected staging write");
  assert.match(error.message, message);
  assert.ok(!inspect(error, { depth: null }).includes(password));
}

function assertNoPassword(root) {
  for (const file of list(root)) {
    const path = join(root, file);
    if (lstatSync(path).isFile()) {
      assert.ok(!readFileSync(path, "utf8").includes(password), file);
    }
  }
}

function assertApplied(root, plan, before) {
  assert.deepEqual(
    list(root),
    [
      ...before,
      ...plan.createDirectories,
      ...Object.keys(plan.templates),
    ].sort(),
  );
  for (const dir of plan.createDirectories) {
    const stat = lstatSync(join(root, dir));
    assert.ok(stat.isDirectory(), dir);
    assert.equal(stat.mode & 0o777, 0o700, dir);
  }
  for (const [file, template] of Object.entries(plan.templates)) {
    const stat = lstatSync(join(root, file));
    assert.ok(stat.isFile(), file);
    assert.equal(stat.mode & 0o777, 0o600, file);
    assert.equal(
      readFileSync(join(root, file), "utf8"),
      file === "etc/ari.conf"
        ? `[general]\nenabled=yes\n[media-spike]\npassword=${password}\ntype=user\nread_only=no\n`
        : template,
      file,
    );
  }
}

test("creates exactly the checked directories and seven private files", (t) => {
  const { root, plan } = stage(t);
  const before = list(root);
  const umask = process.umask(0);
  t.after(() => process.umask(umask));
  const result = applyConfig(root);
  assert.equal(Object.keys(plan.templates).length, 7);
  assertApplied(root, plan, before);
  assert.deepEqual(result, {
    root,
    directories: plan.createDirectories,
    files: Object.keys(plan.templates),
    hosted: "not_run",
  });
});

test("the command line applies the same plan without printing the password", (t) => {
  const { root, plan } = stage(t);
  const before = list(root);
  const run = spawnSync(process.execPath, ["--no-warnings", cli, root], {
    env: { [name]: password },
    encoding: "utf8",
    timeout: 5_000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  assert.ok(!run.stdout.includes(password));
  assert.deepEqual(JSON.parse(run.stdout), {
    root,
    directories: plan.createDirectories,
    files: Object.keys(plan.templates),
    hosted: "not_run",
  });
  assertApplied(root, plan, before);
});

test("the command line rejects bad input with no output and no echo", (t) => {
  const { root } = stage(t);
  const before = list(root);
  for (const [args, value, message] of [
    [[], password, "Expected STAGING_ROOT"],
    [[root, password], password, "Expected STAGING_ROOT"],
    [[root], undefined, `Missing or unsafe ${name}`],
    [[root], `${password}\nread_only=yes`, `Missing or unsafe ${name}`],
    [[`${root}/../${password}`], password, "Invalid private staging path"],
    [[`${root}-missing`], password, "Filesystem error: ENOENT"],
  ]) {
    const run = spawnSync(process.execPath, ["--no-warnings", cli, ...args], {
      env: value === undefined ? {} : { [name]: value },
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.equal(run.stderr, message + "\n");
    assert.deepEqual(list(root), before);
  }
});

test("rejects a missing, empty or unsafe password before creating anything", (t) => {
  const { root } = stage(t);
  const before = list(root);
  for (const value of [
    undefined,
    "",
    " ",
    `${password}\n`,
    `${password}\r`,
    `${password}\nread_only=yes`,
    `${password}\n[other]`,
    `${password};comment`,
    `${password}\\`,
    `${password} `,
    ` ${password}`,
    `${password}\t`,
    `>${password}`,
    `"${password}"`,
    `${password}#`,
    `${password}\${ENV(HOME)}`,
    `${password}:other`,
    `${password}\u007f`,
    `${password}\u00e9`,
    `${password}\u2028`,
    `${password}密`,
    "a".repeat(129),
  ]) {
    setPassword(t, value);
    rejects(root, /^Missing or unsafe VOICE_SPIKE_ARI_PASSWORD$/);
    assert.deepEqual(list(root), before);
  }
});

test("creates nothing when the staged package fails validation", (t) => {
  const { root, plan } = stage(t);
  unlinkSync(join(root, plan.requiredFiles[0]));
  const before = list(root);
  rejects(root, /ENOENT/);
  assert.deepEqual(list(root), before);
});

test("rejects escaping, aliased and shared staging roots", (t) => {
  const { root, parent } = stage(t);
  const before = list(root);
  const alias = join(parent, "alias");
  symlinkSync(root, alias);
  const parentAlias = join(parent, "parent-alias");
  symlinkSync(parent, parentAlias);
  for (const path of [undefined, "stage", `${root}/../stage`, `${root}/`]) {
    rejects(path, /^Invalid private staging path$/);
  }
  for (const path of [alias, `${parentAlias}/stage`]) {
    rejects(path, /^Expected private staging/);
  }
  chmodSync(root, 0o755);
  rejects(root, /^Expected private staging/);
  assert.deepEqual(list(root), before);
});

test("refuses existing or symlinked configuration without changing it", (t) => {
  const { root, parent } = stage(t);
  const outside = join(parent, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "ari.conf"), "keep");
  symlinkSync(outside, join(root, "etc"));
  rejects(root, /^Expected private staging/);
  unlinkSync(join(root, "etc"));
  mkdirSync(join(root, "etc"));
  writeFileSync(join(root, "etc/ari.conf"), "keep");
  rejects(root, /^Expected private staging/);
  assert.deepEqual(readdirSync(root).sort(), ["etc", "opt"]);
  assert.deepEqual(readdirSync(outside), ["ari.conf"]);
  for (const dir of [outside, join(root, "etc")]) {
    assert.equal(readFileSync(join(dir, "ari.conf"), "utf8"), "keep");
  }
});

test("refuses a second run and leaves the first result unchanged", (t) => {
  const { root, plan } = stage(t);
  const before = list(root);
  applyConfig(root);
  setPassword(t, "synthetic-second");
  rejects(root, /^Expected private staging/);
  setPassword(t, password);
  assertApplied(root, plan, before);
});

test("never follows or overwrites a target that appears after validation", (t) => {
  for (const [target, plant] of [
    ["etc/pjsip.conf", (path) => writeFileSync(path, "keep")],
    ["etc/ari.conf", (path) => writeFileSync(path, "keep")],
    ["etc/ari.conf", (path, outside) => symlinkSync(outside, path)],
    [
      "etc/ari.conf",
      (path, outside) => symlinkSync(`${outside}-missing`, path),
    ],
  ]) {
    const { root, parent } = stage(t);
    const outside = join(parent, "outside");
    writeFileSync(outside, "keep");
    const path = join(root, target);
    intercept(t, "openSync", (original, file, ...rest) => {
      if (file === path) plant(path, outside);
      return original(file, ...rest);
    });
    rejects(root, /^Incomplete staging, discard it: EEXIST$/);
    assert.ok(lstatSync(path));
    if (lstatSync(path).isFile()) {
      assert.equal(readFileSync(path, "utf8"), "keep");
    }
    assert.equal(readFileSync(outside, "utf8"), "keep");
    assert.ok(!existsSync(`${outside}-missing`));
  }
});

test("refuses a directory that appears or is redirected after validation", (t) => {
  for (const [dir, plant, message] of [
    ["log", (path) => mkdirSync(path), /: EEXIST$/],
    ["log", (path, outside) => symlinkSync(outside, path), /: EEXIST$/],
    [
      "data/keys",
      (path, outside, root) => {
        renameSync(join(root, "data"), join(root, "moved"));
        symlinkSync(outside, join(root, "data"));
      },
      /: Redirected staging directory$/,
    ],
    [
      "data/keys",
      (path, outside, root) => {
        renameSync(join(root, "etc"), join(root, "moved"));
        symlinkSync(outside, join(root, "etc"));
      },
      /: Redirected staging directory$/,
    ],
  ]) {
    const { root, parent } = stage(t);
    const outside = join(parent, "outside");
    mkdirSync(outside);
    const path = join(root, dir);
    let planted = false;
    // The preceding create is the last point at which another process can act
    // before the directory check of the next one.
    const trigger = dir === "data/keys" ? join(root, "log") : path;
    intercept(t, "mkdirSync", (original, file, ...rest) => {
      if (file === trigger && !planted) {
        planted = true;
        if (trigger !== path) original(file, ...rest);
        plant(path, outside, root);
        if (trigger !== path) return undefined;
      }
      return original(file, ...rest);
    });
    rejects(root, message);
    assert.ok(planted);
    assert.deepEqual(readdirSync(outside), []);
    assertNoPassword(root);
  }
});

test("reports a mid-write failure and never leaves a partial credential", (t) => {
  for (const target of ["etc/rtp.conf", "etc/ari.conf"]) {
    const { root, plan } = stage(t);
    let failing;
    intercept(t, "openSync", (original, file, ...rest) => {
      const fd = original(file, ...rest);
      if (file === join(root, target)) failing = fd;
      return fd;
    });
    intercept(t, "writeFileSync", (original, file, data, ...rest) => {
      if (file !== failing || failing === undefined) {
        return original(file, data, ...rest);
      }
      original(file, data.slice(0, -5), ...rest);
      throw Object.assign(new Error(`ENOSPC: ${data}`), { code: "ENOSPC" });
    });
    rejects(root, /^Incomplete staging, discard it: ENOSPC$/);
    assert.notEqual(failing, undefined);
    assert.throws(() => fs.fstatSync(failing), { code: "EBADF" });
    assert.ok(!existsSync(join(root, target)));
    // Credentials are written last, so no earlier failure can follow them.
    assert.ok(!existsSync(join(root, "etc/ari.conf")));
    assertNoPassword(root);
    for (const file of readdirSync(join(root, "etc"))) {
      assert.equal(
        readFileSync(join(root, "etc", file), "utf8"),
        plan.templates[`etc/${file}`],
      );
    }
    rejects(root, /^Expected private staging/);
  }
});

test("fails closed when the umask prevents the required modes", (t) => {
  const { root } = stage(t);
  const umask = process.umask(0o200);
  t.after(() => process.umask(umask));
  rejects(root, /^Incomplete staging, discard it: Unexpected staging mode$/);
  assertNoPassword(root);
});
