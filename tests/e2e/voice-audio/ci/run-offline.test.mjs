import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { digestBytes, manifestSha256 } from "../evidence/format.mjs";
import { childEnvironment } from "./offline-collector.mjs";
import { parseRequest } from "./run-offline.mjs";

// This file is part of the list the entry runs. Every run below uses a small
// repository in a temporary directory, never the real list.

const entry = fileURLToPath(new URL("./run-offline.mjs", import.meta.url));
const suite = "tests/e2e/voice-audio/sample";
const nodeFile = `${suite}/node.test.mjs`;
const vitestFile = `${suite}/(vitest) [語音].test.ts`;
const pythonFile = `${suite}/test_sample.py`;

const nodeSource = `
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { describe, it, test } from "node:test";
mkdirSync("trace", { recursive: true });
const ran = (name) => appendFileSync("trace/bodies", name + "\\n");
const secrets = Object.keys(process.env).filter((name) => /KEY|TOKEN|CREDENTIAL|DATABASE/.test(name));
assert.deepEqual(secrets, []);
describe("outer", () => {
  describe("inner", () => { it("nested", () => ran("node nested")); });
  it("sibling", () => ran("node sibling"));
});
test("garbage collection is exposed", () => assert.equal(typeof gc, "function"));
describe("late suite", async () => { await null; it("late", () => ran("node late")); });
test({ name: "named by options" }, () => {});
test(function namedByFunction() {});
if (import.meta.main) test("only as the main module", () => {});
`;
const vitestSource = `
import { appendFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
describe("suite", () => {
  it.each([1, 2])("same title", (value) => {
    appendFileSync("trace/bodies", "vitest " + value + "\\n");
    expect(process.env.OPENAI_API_KEY).toBeUndefined();
    expect(process.env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
  });
});
`;
const pythonSource = `
import os, unittest
class Sample(unittest.TestCase):
    def test_one(self):
        with open("trace/bodies", "a") as stream:
            stream.write("python one\\n")
        self.assertNotIn("OPENAI_API_KEY", os.environ)
        with self.subTest(part=1):
            pass
`;
const components = {
  "apps/voice-media-worker/worker.ts": "",
  "apps/api/api.ts": "",
  "infra/migrations/0001.sql": "",
};
const valid = {
  ".gitignore": "/trace/\n",
  ...components,
  [nodeFile]: nodeSource,
  [vitestFile]: vitestSource,
  [pythonFile]: pythonSource,
};
const cases = 10;

// One more Vitest file, and a configuration that can leave it out.
const leftOut = `${suite}/left-out.test.ts`;
const leavingOut = (condition) => ({
  [leftOut]: `
import { mkdirSync, writeFileSync } from "node:fs";
import { it } from "vitest";
mkdirSync("trace", { recursive: true });
writeFileSync("trace/loaded", "");
it("left out", () => {});
`,
  "vitest.config.mjs": `
import { existsSync } from "node:fs";
export default { test: { exclude: ${condition} ? ["**/left-out.test.ts"] : [] } };
`,
});

let scratch;
before(() => {
  scratch = mkdtempSync(join(tmpdir(), "voice-run-offline-"));
});
after(() => rmSync(scratch, { recursive: true, force: true }));

function git(cwd, ...args) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  return execFileSync("git", ["-C", cwd, ...identity, ...args], {
    env,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

function write(repo, files) {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), content);
  }
}

function commit(repo) {
  git(repo, "add", "--all");
  git(repo, "commit", "--quiet", "--no-verify", "--message", "sample");
  return git(repo, "rev-parse", "HEAD");
}

function sample(changes = {}) {
  const repo = mkdtempSync(join(scratch, "repo-"));
  git(repo, "init", "--quiet");
  write(repo, { ...valid, ...changes });
  return { repo, sha: commit(repo) };
}

const argumentsFor = (sha, out, changes = {}) =>
  Object.entries({
    candidate: sha,
    "worker-source": "apps/voice-media-worker",
    "api-source": "apps/api",
    "schema-source": "infra/migrations",
    "missing-modules": "SCENARIO,RTP",
    out,
    ...changes,
  }).flatMap(([name, value]) =>
    value === undefined ? [] : [`--${name}`, value],
  );

// The command itself, in its own process, with credentials in its environment.
function start({ repo, sha }, changes) {
  const out = join(mkdtempSync(join(scratch, "out-")), "evidence");
  const child = spawn(
    process.execPath,
    [entry, ...argumentsFor(sha, out, changes)],
    {
      cwd: repo,
      env: {
        ...process.env,
        OPENAI_API_KEY: "synthetic",
        GOOGLE_APPLICATION_CREDENTIALS: "/synthetic.json",
        DATABASE_URL: "postgres://synthetic.invalid/x",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  const finished = new Promise((settle) =>
    child.once("close", (code, signal) => {
      const file = join(out, "summary.json");
      const summary = existsSync(file)
        ? JSON.parse(readFileSync(file, "utf8"))
        : undefined;
      settle({ code, signal, output, out, summary });
    }),
  );
  return { child, out, finished };
}
const command = (source, changes) => start(source, changes).finished;
const runnerOf = ({ summary }, name) =>
  summary.runners.find(({ runner }) => runner === name);

// A killed process can stay visible until init has reaped it.
async function ended(pid) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      return error.code === "ESRCH";
    }
    await delay(50);
  }
  return false;
}

function refused(result, phase, message) {
  assert.equal(result.code, 1, result.output);
  assert.equal(result.summary.offlinePassed, false);
  assert.equal(result.summary.failure?.phase, phase, result.output);
  assert.equal(result.summary.failure.message, message);
  assert.match(result.output, new RegExp(`${phase} failed`, "u"));
}

function scored(result, expected) {
  assert.equal(result.code, 1, result.output);
  assert.equal(result.summary.failure, undefined, result.output);
  assert.equal(result.summary.offlinePassed, false);
  const { issues, ...counts } = expected;
  for (const [name, count] of Object.entries(counts))
    assert.equal(
      result.summary.result[name],
      count,
      `${name}\n${result.output}`,
    );
  assert.deepEqual(result.summary.result.issues, issues);
  // A refused result still leaves the receipt it was scored from.
  assert.equal(
    digestBytes(readFileSync(join(result.out, "receipt.json"))),
    result.summary.receipt.sha256,
  );
}

test("one command selects, collects, pins, executes, encodes and verifies", async () => {
  const source = sample();
  const result = await command(source);
  assert.equal(result.code, 0, result.output);
  const { summary, out } = result;
  assert.equal(summary.offlinePassed, true);
  const { notFound, missing, issues, notPassed, unexpected, ...totals } =
    summary.result;
  assert.deepEqual(totals, {
    offlinePassed: true,
    expected: cases,
    executed: cases,
    passed: cases,
    failed: 0,
    skipped: 0,
    todo: 0,
    cancelled: 0,
  });
  assert.equal(notFound, 0);
  assert.deepEqual(missing, {
    modules: ["RTP", "SCENARIO"],
    files: [],
    tests: [],
  });
  assert.deepEqual([issues, notPassed, unexpected], [[], [], []]);
  assert.deepEqual(summary.sources, {
    checkoutSha: source.sha,
    workerSha: source.sha,
    apiSha: source.sha,
    schemaSha: source.sha,
  });
  assert.deepEqual(summary.collectionVersions, summary.executionVersions);
  assert.equal(summary.collectionVersions.node, process.version);
  assert.deepEqual(
    summary.runners.map(({ runner, exitCode, stopped }) => [
      runner,
      exitCode,
      stopped,
    ]),
    [
      ["python", 0, null],
      ["vitest", 0, null],
      ["node", 0, null],
    ],
  );

  // The plan was on disk before the first runner started, and the receipt
  // names that same plan.
  const read = (name) => JSON.parse(readFileSync(join(out, name), "utf8"));
  assert.equal(manifestSha256(read("plan.json")), summary.planSha256);
  assert.equal(read("receipt.json").report.planSha256, summary.planSha256);
  assert.ok(
    statSync(join(out, "plan.json")).mtimeMs <=
      statSync(join(out, "execution/node.ndjson.log")).birthtimeMs,
  );
  assert.ok(
    result.output.indexOf(`plan ${summary.planSha256} fixed`) <
      result.output.indexOf("exit=0"),
  );
  // Each body ran once, so collection ran none of them.
  assert.deepEqual(
    readFileSync(join(source.repo, "trace/bodies"), "utf8")
      .trim()
      .split("\n")
      .sort(),
    [
      "node late",
      "node nested",
      "node sibling",
      "python one",
      "vitest 1",
      "vitest 2",
    ],
  );
  // Earlier evidence is never overwritten.
  const repeated = await command(source, { out });
  assert.equal(repeated.code, 1);
  assert.match(repeated.output, /--out: not_empty/u);
});

test("four Node files run at once, each in its own process", async () => {
  // Each file waits for the other three, so fewer at once cannot pass.
  const names = ["a", "b", "c", "d"];
  const waiting = (name) => `
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
test("meets the others", async () => {
  mkdirSync("trace/met", { recursive: true });
  writeFileSync("trace/met/${name}", String(process.pid));
  const deadline = Date.now() + 15_000;
  while (readdirSync("trace/met").length < ${names.length}) {
    assert.ok(Date.now() < deadline, "the other files never started");
    await delay(20);
  }
});
`;
  const source = sample(
    Object.fromEntries(
      names.map((name) => [`${suite}/meet-${name}.test.mjs`, waiting(name)]),
    ),
  );
  const result = await command(source);
  assert.equal(result.code, 0, result.output);
  assert.equal(result.summary.result.passed, cases + names.length);
  const pids = names.map((name) =>
    readFileSync(join(source.repo, "trace/met", name), "utf8"),
  );
  assert.equal(new Set(pids).size, names.length);
});

describe("collection fails closed", () => {
  test("an empty selection", async () => {
    const { repo } = sample();
    for (const file of [nodeFile, vitestFile, pythonFile])
      rmSync(join(repo, file));
    write(repo, { [`${suite}/db.hosted.test.ts`]: "" });
    const result = await command({ repo, sha: commit(repo) });
    refused(result, "discovery", "files: no_offline_files");
    assert.equal(existsSync(join(result.out, "collection")), false);
  });

  test("a selected file without cases", async () => {
    const file = `${suite}/empty.test.mjs`;
    const result = await command(sample({ [file]: "export {};\n" }));
    refused(result, "collection", "collection: no_cases");
    assert.deepEqual(result.summary.failure.details.files, [file]);
    assert.equal(existsSync(join(result.out, "plan.json")), false);
  });

  test("a selected file that its runner leaves out", async () => {
    const result = await command(sample(leavingOut("true")));
    refused(result, "collection", "collection: no_cases");
    assert.deepEqual(result.summary.failure.details.files, [leftOut]);
    assert.equal(existsSync(join(result.out, "plan.json")), false);
  });

  test("files that cannot be loaded are all named with their logs", async () => {
    const broken = `${suite}/broken.test.mjs`;
    const exits = `${suite}/exits.test.mjs`;
    const result = await command(
      sample({
        [broken]: 'throw new Error("cannot load");\n',
        [exits]:
          'import { test } from "node:test";\ntest("a", () => {});\nprocess.exit(0);\n',
        [pythonFile]: "import missing_module\n",
      }),
    );
    refused(result, "collection", "collection: collection_failed");
    const { failures } = result.summary.failure.details;
    assert.deepEqual(failures.map(({ subject }) => subject).sort(), [
      broken,
      exits,
      pythonFile,
    ]);
    const { log } = failures.find(({ subject }) => subject === broken);
    assert.match(readFileSync(log, "utf8"), /cannot load/u);
  });

  test("a file that never finishes loading", async () => {
    const file = `${suite}/hangs.test.mjs`;
    const result = await command(
      sample({ [file]: "await new Promise((r) => setTimeout(r, 60_000));\n" }),
      { "collect-timeout-seconds": "6" },
    );
    refused(result, "collection", "collection: timeout");
    assert.deepEqual(
      result.summary.failure.details.failures
        .filter(({ stopped }) => stopped === "timeout")
        .map(({ subject }) => subject),
      [file],
    );
  });
});

describe("execution cannot change the plan or earn missing credit", () => {
  test("cases dropped and renamed after collection stay missing", async () => {
    // Registers something else the second time it is loaded.
    const changing = `${suite}/changing.test.mjs`;
    const result = await command(
      sample({
        [changing]: `
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { test } from "node:test";
const again = existsSync("trace/loaded");
mkdirSync("trace", { recursive: true });
writeFileSync("trace/loaded", "");
test("kept", () => {});
if (!again) test("dropped", () => {});
test(again ? "renamed" : "original", () => {});
`,
      }),
    );
    scored(result, {
      expected: cases + 3,
      executed: cases + 1,
      passed: cases + 1,
      notFound: 2,
      issues: ["missing_test", "unexpected_test"],
    });
    assert.deepEqual(
      result.summary.result.missing.tests.map(({ namePath }) => namePath),
      [["dropped"], ["original"]],
    );
    assert.deepEqual(
      result.summary.result.unexpected.map(({ namePath }) => namePath),
      [["renamed"]],
    );
  });

  test("a whole file dropped after collection stays missing", async () => {
    const result = await command(
      sample(leavingOut('existsSync("trace/loaded")')),
    );
    scored(result, {
      expected: cases + 1,
      executed: cases,
      passed: cases,
      notFound: 1,
      issues: ["missing_file", "missing_test"],
    });
    assert.deepEqual(result.summary.result.missing.files, [leftOut]);
    // Every runner was content, so only the plan can tell.
    assert.ok(result.summary.runners.every(({ exitCode }) => exitCode === 0));
  });

  test("skips in all three runners", async () => {
    const result = await command(
      sample({
        [nodeFile]: `${nodeSource}\ntest("n", { skip: "" }, () => {});\n`,
        [vitestFile]: `${vitestSource}\nit.skip("v", () => {});\n`,
        [pythonFile]: `${pythonSource}
    @unittest.skip("p")
    def test_skipped(self):
        pass
`,
      }),
    );
    scored(result, {
      expected: cases + 3,
      executed: cases,
      passed: cases,
      skipped: 3,
      notFound: 0,
      issues: ["file_not_passed", "test_not_passed"],
    });
  });

  test("todos in all three runners", async () => {
    const result = await command(
      sample({
        [nodeFile]: `${nodeSource}\ntest.todo("n");\n`,
        [vitestFile]: `${vitestSource}\nit.todo("v");\n`,
        [pythonFile]: `${pythonSource}
    @unittest.expectedFailure
    def test_todo(self):
        self.fail("not yet")
`,
      }),
    );
    scored(result, {
      expected: cases + 3,
      executed: cases,
      passed: cases,
      todo: 3,
      notFound: 0,
      issues: ["file_not_passed", "test_not_passed"],
    });
  });

  test("failures in all three runners", async () => {
    const result = await command(
      sample({
        [nodeFile]: `${nodeSource}\ntest("n", () => assert.equal(1n, 2n, "node text"));\n`,
        [vitestFile]: `${vitestSource}\nit("v", () => { throw new Error("vitest text"); });\n`,
        [pythonFile]: `${pythonSource}
    def test_fails(self):
        with self.subTest(part=2):
            self.fail("python text")
`,
      }),
    );
    scored(result, {
      expected: cases + 3,
      executed: cases + 3,
      passed: cases,
      failed: 3,
      notFound: 0,
      issues: ["file_not_passed", "run_not_passed", "test_not_passed"],
    });
    const logs = join(result.out, "execution");
    for (const [log, text] of [
      ["node.ndjson.log", /node text/u],
      ["vitest.json.log", /vitest text/u],
      ["python-0.json.log", /python text/u],
    ])
      assert.match(readFileSync(join(logs, log), "utf8"), text);
  });

  test("cases cancelled by their suite", async () => {
    const result = await command(
      sample({
        [nodeFile]: `${nodeSource}
describe("slow", { timeout: 100 }, () => {
  it("running", () => new Promise((settle) => setTimeout(settle, 2_000)));
  it("waiting", () => {});
});
`,
      }),
    );
    scored(result, {
      expected: cases + 2,
      executed: cases,
      passed: cases,
      cancelled: 2,
      notFound: 0,
      issues: ["file_not_passed", "run_not_passed", "test_not_passed"],
    });
  });

  test("a runner that exceeds its limit is killed with its children", async () => {
    // One limit covers all three runners. On a loaded machine Node may not have
    // started within the short one, and then there is nothing here to check.
    let source, result, pidFile;
    for (const seconds of ["4", "20", "60"]) {
      source = sample({
        [nodeFile]: `${nodeSource}
test("hangs", async () => {
  appendFileSync("trace/pid", String(process.pid));
  await new Promise((settle) => setTimeout(settle, 120_000));
});
`,
      });
      pidFile = join(source.repo, "trace/pid");
      result = await command(source, { "run-timeout-seconds": seconds });
      if (existsSync(pidFile)) break;
    }
    assert.equal(result.code, 1, result.output);
    assert.equal(runnerOf(result, "node").stopped, "timeout");
    // Node had already written events, so they are scored, not discarded.
    const { issues, missing, notPassed } = result.summary.result;
    scored(result, { expected: cases + 1, issues });
    assert.ok(issues.includes("run_not_passed"));
    assert.ok(issues.includes("file_not_passed"));
    assert.ok(
      [...missing.tests, ...notPassed].some(
        ({ namePath }) => namePath[0] === "hangs",
      ),
    );
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.equal(await ended(pid), true);
  });

  test("a test process that dies fails its file", async () => {
    const result = await command(
      sample({
        [`${suite}/dies.test.mjs`]: `
import { test } from "node:test";
test("before", () => {});
test("dies", () => process.exit(7));
test("after", () => {});
`,
      }),
    );
    // `dies` and `after` cannot have finished. Whether Node still delivers
    // `before` depends on how much it had flushed.
    const { expected, passed, missing, issues } = result.summary.result;
    scored(result, { expected: cases + 3, failed: 0, issues });
    assert.ok(passed <= cases + 1);
    assert.deepEqual(
      missing.tests
        .map(({ namePath: [name] }) => name)
        .filter((name) => name !== "before"),
      ["after", "dies"],
    );
    assert.equal(expected, passed + missing.tests.length);
    assert.deepEqual(issues, [
      "file_not_passed",
      "missing_test",
      "run_not_passed",
    ]);
    assert.equal(runnerOf(result, "node").exitCode, 1);
  });

  test("a runner that dies without evidence leaves no receipt", async () => {
    const result = await command(
      sample({
        [pythonFile]: `${pythonSource}
    def test_dies(self):
        os._exit(3)
`,
      }),
    );
    refused(result, "execution", "execution.python: no_evidence");
    assert.equal(runnerOf(result, "python").exitCode, 3);
    assert.equal(existsSync(join(result.out, "receipt.json")), false);
    // The plan it failed against and the runner's log are both kept.
    assert.ok(existsSync(join(result.out, "plan.json")));
    assert.ok(existsSync(join(result.out, "execution/python-0.json.log")));
  });

  test("a run that edits its own sources", async () => {
    const result = await command(
      sample({
        [nodeFile]: `${nodeSource}\ntest("edits", () => appendFileSync("apps/api/api.ts", "changed"));\n`,
      }),
    );
    refused(result, "encoding", "checkoutSha: dirty_worktree");
    assert.equal(existsSync(join(result.out, "receipt.json")), false);
  });

  test("a cancelled command stops its runner and still reports", async () => {
    const source = sample({
      [nodeFile]: `${nodeSource}
test("hangs", async () => {
  appendFileSync("trace/pid", String(process.pid));
  await new Promise((settle) => setTimeout(settle, 60_000));
});
`,
    });
    const { child, finished } = start(source);
    const pidFile = join(source.repo, "trace/pid");
    while (!existsSync(pidFile) && child.exitCode === null) await delay(50);
    child.kill("SIGTERM");
    const result = await finished;
    refused(result, "execution", "execution.node: cancelled");
    assert.equal(runnerOf(result, "node").stopped, "cancelled");
  });
});

describe("unmeasured or different sources are refused before collection", () => {
  let source;
  let stale;
  before(() => {
    source = sample();
    // The same components one commit earlier, in a checkout of their own.
    stale = join(scratch, "stale");
    cpSync(source.repo, stale, { recursive: true });
    write(source.repo, { "apps/api/api.ts": "newer" });
    source.sha = commit(source.repo);
  });

  async function refusedBeforeCollection(changes, message, sha = source.sha) {
    const result = await command({ repo: source.repo, sha }, changes);
    refused(result, "preflight", message);
    assert.deepEqual(readdirSync(result.out).sort(), [
      "request.json",
      "summary.json",
    ]);
    return result.summary.failure.details;
  }

  test("modified, untracked and hidden files", async () => {
    const dirty = "checkoutSha: dirty_worktree";
    write(source.repo, { [nodeFile]: "changed" });
    const modified = await refusedBeforeCollection({}, dirty);
    assert.deepEqual(modified.entries, [` M ${nodeFile}`]);
    // Git reports nothing for a file it was told to leave alone.
    git(source.repo, "update-index", "--skip-worktree", nodeFile);
    assert.equal(git(source.repo, "status", "--porcelain"), "");
    const hidden = await refusedBeforeCollection({}, dirty);
    assert.deepEqual(hidden.entries, [`S ${nodeFile}`]);
    git(source.repo, "update-index", "--no-skip-worktree", nodeFile);
    git(source.repo, "checkout", "--quiet", "--", nodeFile);
    write(source.repo, { "extra.txt": "" });
    const untracked = await refusedBeforeCollection({}, dirty);
    assert.deepEqual(untracked.entries, ["?? extra.txt"]);
    rmSync(join(source.repo, "extra.txt"));
  });

  test("a candidate that is not the checkout", async () => {
    const previous = git(source.repo, "rev-parse", "HEAD^");
    for (const [sha, message] of [
      [previous, "checkoutSha: candidate_mismatch"],
      ["0".repeat(40), "checkoutSha: candidate_mismatch"],
      [source.sha.slice(0, 12), "candidateSha: invalid_format"],
      ["HEAD", "candidateSha: invalid_format"],
    ])
      await refusedBeforeCollection({}, message, sha);
  });

  test("a component that is absent, unversioned, dirty or older", async () => {
    const plain = mkdtempSync(join(scratch, "plain-"));
    mkdirSync(join(source.repo, "trace"), { recursive: true });
    for (const [name, field] of [
      ["worker-source", "workerSha"],
      ["api-source", "apiSha"],
      ["schema-source", "schemaSha"],
    ]) {
      await refusedBeforeCollection(
        { [name]: "does/not/exist" },
        `${field}: unmeasured_revision`,
      );
      await refusedBeforeCollection(
        { [name]: join(stale, "apps/api") },
        `${field}: component_revision_mismatch`,
      );
    }
    await refusedBeforeCollection(
      { "api-source": plain },
      "apiSha: unmeasured_revision",
    );
    await refusedBeforeCollection(
      { "api-source": "trace" },
      "apiSha: untracked_source",
    );
    write(stale, { "apps/api/api.ts": "edited" });
    await refusedBeforeCollection(
      { "api-source": join(stale, "apps/api") },
      "apiSha: dirty_worktree",
    );
  });

  test("evidence inside the checkout", async () => {
    const out = join(source.repo, "evidence");
    const result = await command(source, { out });
    assert.equal(result.code, 1);
    assert.match(result.output, /checkoutSha: dirty_worktree/u);
    rmSync(out, { recursive: true });
  });
});

test("every input is explicit", () => {
  const argv = argumentsFor("a".repeat(40), "out");
  const request = parseRequest(argv, "/repo");
  assert.deepEqual(request.missingModules, ["SCENARIO", "RTP"]);
  assert.equal(request.repo, "/repo");
  assert.equal(request.sources.apiSha, "/repo/apps/api");
  const change = (changes) => () =>
    parseRequest(argumentsFor("a".repeat(40), "out", changes), "/repo");
  assert.deepEqual(change({ "missing-modules": "none" })().missingModules, []);
  for (const name of [
    "candidate",
    "worker-source",
    "api-source",
    "schema-source",
    "missing-modules",
    "out",
  ])
    for (const value of [undefined, "", " "])
      assert.throws(change({ [name]: value }), {
        path: `--${name}`,
        code: "missing_input",
      });
  for (const value of ["0", "1.5", "1m", ""])
    assert.throws(change({ "run-timeout-seconds": value }), {
      code: "invalid_timeout",
    });
  assert.throws(change({ unknown: "x" }), {
    code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
  });
});

test("child processes inherit only what is listed", () => {
  const env = childEnvironment("/empty", {
    PATH: "/bin",
    TMPDIR: "/tmp",
    HOME: "/home/someone",
    OPENAI_API_KEY: "x",
    NODE_OPTIONS: "--import=x",
    NODE_TEST_CONTEXT: "child-v8",
    VOICE_AUDIO_HOSTED_PG: "1",
  });
  assert.deepEqual(Object.keys(env).sort(), [
    "CI",
    "HOME",
    "NO_COLOR",
    "PATH",
    "PYTHONDONTWRITEBYTECODE",
    "TMPDIR",
  ]);
  assert.equal(env.HOME, "/empty");
});
