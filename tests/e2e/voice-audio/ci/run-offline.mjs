import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { run } from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  artifactRef,
  check,
  commitSha,
  digestBytes,
} from "../evidence/format.mjs";
import { buildOfflinePlan, discoverOfflineFiles } from "./discovery.mjs";
import {
  PYTHON_LOADER,
  agreedVersion,
  childEnvironment,
  collectOfflineTests,
  openVitest,
  reject,
  runBounded,
  succeeded,
} from "./offline-collector.mjs";
import {
  encodeOfflineReceipt,
  verifyOfflineReceipt,
} from "./offline-receipt.mjs";

// The single offline entry: select, collect, pin the plan, execute in new
// processes, encode the receipt and verify it. See README.md for usage.
// Selection, conversion and scoring stay in discovery.mjs, offline-results.mjs
// and offline-receipt.mjs. Nothing here decides whether a case passed.

const self = fileURLToPath(import.meta.url);
// `run()` takes one file at a time unless told otherwise. The whole list then
// needs longer than the default run limit. Each file keeps its own process.
const NODE_FILES_AT_ONCE = 4;
const components = { workerSha: "worker", apiSha: "api", schemaSha: "schema" };
const required = [
  "candidate",
  ...Object.values(components).map((name) => `${name}-source`),
  "missing-modules",
  "out",
];
const defaults = {
  repo: ".",
  "collect-timeout-seconds": "300",
  "run-timeout-seconds": "600",
};

/** Paths are resolved against `cwd`. Nothing is guessed for a missing input. */
export function parseRequest(argv, cwd = process.cwd()) {
  const { values } = parseArgs({
    args: argv,
    options: Object.fromEntries(
      [...required, ...Object.keys(defaults)].map((name) => [
        name,
        { type: "string" },
      ]),
    ),
  });
  for (const name of required)
    check(values[name]?.trim(), `--${name}`, "missing_input");
  const seconds = (name) => {
    const value = values[name] ?? defaults[name];
    check(/^[1-9]\d{0,4}$/u.test(value), `--${name}`, "invalid_timeout");
    return Number(value) * 1000;
  };
  const modules = values["missing-modules"];
  return {
    candidateSha: values.candidate,
    repo: resolve(cwd, values.repo ?? defaults.repo),
    sources: Object.fromEntries(
      Object.entries(components).map(([field, name]) => [
        field,
        resolve(cwd, values[`${name}-source`]),
      ]),
    ),
    // An unset shell variable must not read as "nothing is missing".
    missingModules: modules === "none" ? [] : modules.split(","),
    out: resolve(cwd, values.out),
    collectTimeoutMs: seconds("collect-timeout-seconds"),
    runTimeoutMs: seconds("run-timeout-seconds"),
  };
}

function git(directory, ...args) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  return execFileSync(
    "git",
    ["--no-optional-locks", "-C", directory, ...args],
    { env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: "pipe" },
  );
}

// Measure one source directory in its own checkout. A failed measurement is an
// error, never a reason to fall back to the candidate.
function measureRevision(path, directory) {
  let sha, tracked, changes, flags;
  try {
    sha = git(directory, "rev-parse", "--verify", "HEAD^{commit}").trim();
    tracked = git(directory, "ls-tree", "--name-only", "HEAD");
    changes = git(
      directory,
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--",
      ".",
    );
    flags = git(directory, "ls-files", "-v", "--", ".");
  } catch (error) {
    reject(path, "unmeasured_revision", {
      directory,
      reason: String(error.stderr || error.message).trim(),
    });
  }
  check(tracked !== "", path, "untracked_source");
  const lines = (text) => text.split("\n").filter(Boolean);
  // `git status` stays silent about assume-unchanged and skip-worktree files,
  // including everything a sparse checkout left out.
  const entries = [
    ...lines(changes),
    ...lines(flags).filter((line) => !line.startsWith("H ")),
  ];
  if (entries.length)
    reject(path, "dirty_worktree", {
      directory,
      entries: entries.slice(0, 50),
    });
  return sha;
}

function measureSources({ candidateSha, repo, sources }) {
  const measured = { checkoutSha: measureRevision("checkoutSha", repo) };
  check(
    measured.checkoutSha === candidateSha,
    "checkoutSha",
    "candidate_mismatch",
  );
  for (const [field, directory] of Object.entries(sources)) {
    measured[field] = measureRevision(field, directory);
    check(
      measured[field] === candidateSha,
      field,
      "component_revision_mismatch",
    );
  }
  return measured;
}

const identity = ({ file, namePath, testId }) =>
  JSON.stringify([file, namePath, testId]);
const saveJson = (path, value) =>
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, {
    flag: "wx",
    mode: 0o400,
  });

// ---------------------------------------------------------------------
// Execution. Each runner writes its evidence to a file of its own, so output
// from the tests cannot be mistaken for it.
// ---------------------------------------------------------------------

// The `Result` in python-case-identity.test.mjs, plus the two outcomes that
// carry only a direct case ID.
const PYTHON_RUNNER = `${PYTHON_LOADER}
class Result(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.started = []
        self.successes = []
        self.events = dict(failures=[], errors=[], skipped=[])

    def startTest(self, test):
        super().startTest(test)
        self.started.append(test.id())
        self.offsets = {key: len(getattr(self, key)) for key in self.events}

    def addSuccess(self, test):
        super().addSuccess(test)
        self.successes.append(test.id())

    def stopTest(self, test):
        for key, start in self.offsets.items():
            for item, detail in getattr(self, key)[start:]:
                event = dict(id=item.id(), run=len(self.started) - 1)
                if isinstance(item, unittest.case._SubTest):
                    if item.test_case is not test:
                        raise ValueError("wrong parent")
                    event["parentId"] = item.test_case.id()
                elif item is not test:
                    raise ValueError("unknown test")
                self.events[key].append(event)
        super().stopTest(test)

result = Result()
suite.run(result)
for key in ("failures", "errors", "skipped"):
    for item, detail in getattr(result, key):
        print(key, item.id(), detail, sep="\\n", file=sys.stderr)
        if isinstance(item, unittest.suite._ErrorHolder):
            result.events[key].append(dict(fixtureId=item.id()))
outcome = dict(
    started=result.started,
    successes=result.successes,
    expectedFailures=[test.id() for test, _ in result.expectedFailures],
    unexpectedSuccesses=[test.id() for test in result.unexpectedSuccesses],
    **result.events,
)
with open(out, "x") as stream:
    json.dump(dict(version=platform.python_version(), outcome=outcome), stream)
sys.exit(0 if result.wasSuccessful() else 1)
`;

// JSON drops an Error's message and stack, and a thrown value can be anything.
// Keep the fields offline-results.mjs reads and enough text to diagnose.
function plainError(error) {
  if (!(error instanceof Error)) return { message: String(error) };
  const { code, failureType, exitCode, signal, message, stack, cause } = error;
  return {
    code,
    failureType,
    exitCode,
    signal,
    message,
    stack,
    ...(cause !== undefined && { cause: plainError(cause) }),
  };
}

function plainEvent({ type, data }) {
  if (!data?.details?.error) return { type, data };
  const details = { ...data.details, error: plainError(data.details.error) };
  return { type, data: { ...data, details } };
}

async function executeNode(files, out) {
  const evidence = openSync(out, "wx", 0o600);
  const append = (row) => appendFileSync(evidence, `${JSON.stringify(row)}\n`);
  append({ version: process.version });
  let success = false;
  // The Asterisk suite's documented command has this flag. Without it, its
  // garbage-collection cases skip themselves.
  const execArgv = ["--expose-gc"];
  const options = { files, execArgv, concurrency: NODE_FILES_AT_ONCE };
  for await (const event of run(options)) {
    const row = plainEvent(event);
    append(row);
    if (row.type === "test:fail")
      console.log(row.data.file, row.data.name, row.data.details?.error);
    if (row.type === "test:summary" && row.data.file === undefined)
      success = row.data.success;
  }
  closeSync(evidence);
  return success;
}

// Read each native value while its methods still work. offline-results.mjs
// interprets them in the controller, through the same interface.
function snapshotModule(module) {
  return {
    type: module.type,
    relativeModuleId: module.relativeModuleId,
    state: module.state(),
    tests: [...module.children.allTests()].map((test) => {
      const ancestors = [];
      for (let node = test.parent; node?.type === "suite"; node = node.parent)
        ancestors.unshift({ type: node.type, name: node.name });
      return {
        type: test.type,
        id: test.id,
        name: test.name,
        ancestors,
        mode: test.options.mode,
        state: test.result().state,
      };
    }),
  };
}

function restoreModule({ type, relativeModuleId, state, tests }) {
  const module = { type, relativeModuleId, state: () => state };
  const cases = tests.map(({ ancestors, mode, state: outcome, ...test }) => ({
    ...test,
    options: { mode },
    result: () => ({ state: outcome }),
    parent: ancestors.reduce((parent, node) => ({ ...node, parent }), module),
  }));
  return { ...module, children: { allTests: () => cases } };
}

async function executeVitest(files, out) {
  const { context, version } = await openVitest(process.cwd(), files);
  await context.start();
  const errors = context.state.getUnhandledErrors();
  for (const error of errors) console.error(error);
  const modules = [...context.state.getTestModules()].map(snapshotModule);
  writeFileSync(out, JSON.stringify({ version, modules }), { flag: "wx" });
  await context.close();
  return !errors.length && modules.every(({ state }) => state === "passed");
}

// One deadline covers all three, so the summary is written before a job limit
// that allows for it. Node runs last: it has most of the files, and what it
// wrote before being stopped can still be scored.
async function executeOfflineTests({
  repo,
  files,
  directory,
  env,
  deadline,
  signal,
  onRun,
}) {
  mkdirSync(directory);
  async function execute(runner, name, argv) {
    const out = join(directory, name);
    const terminal = await runBounded([...argv, out], {
      cwd: repo,
      env,
      deadline,
      signal,
      log: `${out}.log`,
    });
    onRun({ runner, ...terminal });
    if (signal?.aborted) reject(`execution.${runner}`, "cancelled");
    // Without any evidence there is nothing to put in a receipt.
    if (!existsSync(out))
      reject(`execution.${runner}`, terminal.stopped ?? "no_evidence");
    return { terminal, text: readFileSync(out, "utf8") };
  }
  const own = (kind, list) => [
    process.execPath,
    self,
    kind,
    JSON.stringify(list),
  ];

  const python = [];
  for (const file of files.filter((name) => name.endsWith(".py"))) {
    const argv = ["python3", "-B", "-c", PYTHON_RUNNER, file];
    const ran = await execute("python", `python-${python.length}.json`, argv);
    python.push({ file, ...ran, ...JSON.parse(ran.text) });
  }

  const vitestFiles = files.filter((file) => file.endsWith(".test.ts"));
  const vitest = await execute(
    "vitest",
    "vitest.json",
    own("child-vitest", vitestFiles),
  );
  const { version, modules } = JSON.parse(vitest.text);

  const nodeFiles = files.filter((file) => file.endsWith(".test.mjs"));
  const node = await execute(
    "node",
    "node.ndjson",
    own("child-node", nodeFiles),
  );
  // A line that was cut off mid-write has no newline and is not evidence.
  const [header, ...events] = node.text
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line));

  return {
    status: [node, vitest, ...python].every((ran) => succeeded(ran.terminal))
      ? "passed"
      : "failed",
    versions: {
      node: header?.version,
      vitest: version,
      python: agreedVersion(
        "python",
        python.map((ran) => ran.version),
      ),
    },
    runners: {
      node: { events, files: nodeFiles, options: { cwd: repo } },
      vitest: { modules: modules.map(restoreModule) },
      python: python.map(({ file, outcome, terminal }) => ({
        file,
        outcome,
        processOutcome: succeeded(terminal) ? "completed" : "failed",
      })),
    },
  };
}

// ---------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------

function printSummary({ planSha256, runners, receipt, result, failure }) {
  const say = (label, value) => console.log(`${label.padEnd(10)} ${value}`);
  if (planSha256) say("plan", planSha256);
  for (const { runner, exitCode, signal, stopped, durationMs } of runners)
    say(
      runner,
      `exit=${exitCode} signal=${signal} stopped=${stopped} ms=${durationMs}`,
    );
  if (receipt) say("receipt", receipt.sha256);
  if (result) {
    const { missing, issues, notPassed, unexpected, offlinePassed, ...totals } =
      result;
    say(
      "cases",
      Object.entries(totals)
        .map(([name, count]) => `${name}=${count}`)
        .join(" "),
    );
    say("modules", `missing=${missing.modules.join(",") || "none"}`);
    for (const row of notPassed)
      say(row.status, `${row.file} ${JSON.stringify(row.namePath)}`);
    for (const row of missing.tests)
      say("not found", `${row.file} ${JSON.stringify(row.namePath)}`);
    for (const row of unexpected)
      say("unexpected", `${row.file} ${JSON.stringify(row.namePath)}`);
    if (issues.length) say("issues", issues.join(","));
    say("passed", offlinePassed);
  }
  if (failure) {
    console.error(`${failure.phase} failed: ${failure.message}`);
    if (failure.details)
      console.error(JSON.stringify(failure.details, null, 2));
  }
}

/**
 * Run the whole offline list for one candidate. Every outcome after the output
 * directory exists, including a refusal, leaves `summary.json` in it.
 */
export async function runOffline(request, { signal, argv = [] } = {}) {
  const { candidateSha, repo, missingModules, out } = request;
  mkdirSync(out, { recursive: true, mode: 0o700 });
  check(readdirSync(out).length === 0, "--out", "not_empty");
  saveJson(join(out, "request.json"), { ...request, argv });
  const summary = { candidateSha, offlinePassed: false, runners: [] };
  const home = mkdtempSync(join(tmpdir(), "voice-offline-"));
  let phase = "preflight";
  try {
    commitSha(candidateSha, "candidateSha");
    const root = git(repo, "rev-parse", "--show-toplevel").trimEnd();
    const source = { ...request, repo: root };
    summary.sources = measureSources(source);

    phase = "discovery";
    const trackedFiles = git(
      root,
      "ls-tree",
      "-r",
      "--name-only",
      "-z",
      "--full-tree",
      candidateSha,
    )
      .split("\0")
      .slice(0, -1);
    const files = discoverOfflineFiles(trackedFiles);
    summary.files = files.length;

    phase = "collection";
    const env = childEnvironment(home);
    const collected = await collectOfflineTests({
      repo: root,
      files,
      env,
      signal,
      directory: join(out, "collection"),
      deadline: Date.now() + request.collectTimeoutMs,
    });

    phase = "plan";
    const { plan, planSha256 } = buildOfflinePlan({
      candidateSha,
      files,
      missingModules,
      tests: collected.tests,
    });
    // Fixed before anything executes. The in-memory copy is the one verified.
    const pins = Object.freeze({
      candidateSha,
      ...summary.sources,
      trackedFiles,
      collectedTests: collected.tests,
      missingModules,
      planSha256,
      collectionVersions: collected.versions,
    });
    saveJson(join(out, "plan.json"), plan);
    saveJson(join(out, "pins.json"), pins);
    Object.assign(summary, {
      planSha256,
      collectionVersions: collected.versions,
    });
    console.log(`plan ${planSha256} fixed with ${plan.tests.length} cases`);

    phase = "execution";
    const executed = await executeOfflineTests({
      repo: root,
      files,
      env,
      signal,
      directory: join(out, "execution"),
      deadline: Date.now() + request.runTimeoutMs,
      onRun: (terminal) => summary.runners.push(terminal),
    });
    summary.executionVersions = executed.versions;

    phase = "encoding";
    const { python, ...runners } = executed.runners;
    const bytes = encodeOfflineReceipt(
      {
        candidateSha,
        // Measured again: a run that changed its own sources proves nothing.
        ...measureSources(source),
        planSha256,
        versions: executed.versions,
        status: executed.status,
      },
      {
        ...runners,
        python: python.map((ran) => ({
          ...ran,
          testIds: collected.pythonTestIds.get(ran.file),
        })),
      },
    );
    const artifact = artifactRef(digestBytes(bytes));
    const receipt = join(out, "receipt.json");
    writeFileSync(receipt, bytes, { flag: "wx", mode: 0o400 });
    summary.receipt = artifact;

    phase = "verification";
    const { observed, ...result } = verifyOfflineReceipt(
      { ...pins, executionVersions: executed.versions, artifact },
      readFileSync(receipt),
    );
    // Name the rows behind a refusal. The verdict above is not derived here.
    const planned = new Set(collected.tests.map(identity));
    summary.offlinePassed = result.offlinePassed;
    summary.result = {
      ...result,
      notPassed: observed.tests.filter(({ status }) => status !== "passed"),
      unexpected: observed.tests.filter((row) => !planned.has(identity(row))),
    };
  } catch (error) {
    const { message, path, code, details } = error;
    summary.failure = { phase, message, path, code, details };
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
  saveJson(join(out, "summary.json"), summary);
  return summary;
}

async function main(argv) {
  const [kind, files, out] = argv;
  if (kind === "child-node") return executeNode(JSON.parse(files), out);
  if (kind === "child-vitest") return executeVitest(JSON.parse(files), out);

  const cancel = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"])
    process.once(name, () => cancel.abort());
  const request = parseRequest(argv);
  const summary = await runOffline(request, { signal: cancel.signal, argv });
  printSummary(summary);
  console.log(`evidence   ${relative(process.cwd(), request.out) || "."}`);
  return summary.offlinePassed;
}

if (process.argv[1] && resolve(process.argv[1]) === self) {
  main(process.argv.slice(2)).then(
    (passed) => process.exit(passed === true ? 0 : 1),
    (error) => {
      console.error(error.name === "EvidenceError" ? error.message : error);
      process.exit(1);
    },
  );
}
