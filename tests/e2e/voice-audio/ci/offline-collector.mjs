import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import * as nodeTest from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EvidenceError, check } from "../evidence/format.mjs";
import {
  collectNodeTestIdentities,
  collectPythonTestIdentities,
  collectVitestTestIdentities,
} from "./offline-results.mjs";

// Pre-execution collection only. Every file is loaded in a process of its own
// that never calls a case body, and none of those processes is reused by
// run-offline.mjs to execute anything.

const self = fileURLToPath(import.meta.url);
const NODE_COLLECTORS = 4;
// rtp/playback-cutoff.test.mjs starts itself again when this flag is missing,
// and that second process would really run its cases during collection.
const TRANSFORM_TYPES = "--experimental-transform-types";

/** A coded error that also carries local diagnostics for the summary. */
export function reject(path, code, details) {
  const error = new EvidenceError(path, code);
  if (details !== undefined) error.details = details;
  throw error;
}

// An allowlist, so a credential nobody has thought of yet is dropped as well.
// HOME moves too: gcloud, npm and similar tools read credentials from there.
// TMPDIR stays the caller's, because sip-ua-spike checks real path limits and a
// deeper directory would fail cases that pass everywhere else.
const INHERITED = ["PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ"];

export function childEnvironment(home, source = process.env) {
  const env = {};
  for (const name of INHERITED)
    if (source[name] !== undefined) env[name] = source[name];
  return {
    ...env,
    HOME: home,
    CI: "true",
    NO_COLOR: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
}

/**
 * Run one process in its own group until it exits, the phase deadline passes
 * or the caller aborts. Whatever is left of the group is killed in each case.
 * The terminal state is returned rather than thrown, so partial evidence and
 * the log can still be inspected.
 */
export function runBounded(argv, { cwd, env, deadline, signal, log }) {
  return new Promise((settle) => {
    const started = Date.now();
    const output = openSync(log, "wx", 0o600);
    const [command, ...args] = argv;
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", output, output],
    });
    closeSync(output);
    let stopped = null;
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // The whole group is already gone.
      }
    };
    const stop = (reason) => {
      stopped ??= reason;
      killGroup();
    };
    const onAbort = () => stop("cancelled");
    const timer = setTimeout(
      () => stop("timeout"),
      Math.max(0, deadline - started),
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const finish = (exitCode, exitSignal, spawnError) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      killGroup();
      settle({
        argv,
        exitCode,
        signal: exitSignal,
        stopped,
        ...(spawnError && { spawnError: spawnError.code ?? "unknown" }),
        durationMs: Date.now() - started,
        log,
      });
    };
    child.once("error", (error) => finish(null, null, error));
    child.once("exit", (code, exitSignal) => finish(code, exitSignal));
  });
}

export const succeeded = (run) => run.exitCode === 0 && run.stopped === null;

/** Every process of one runner must have measured the same version. */
export function agreedVersion(runner, measured) {
  const versions = new Set(measured);
  check(versions.size === 1, `runnerVersion.${runner}`, "version_mismatch");
  return [...versions][0];
}

// Collection and execution must select the same files with the same config, so
// both open Vitest here. Paths are matched exactly, never as filters.
export async function openVitest(repo, files) {
  const { createVitest, version } = await import("vitest/node");
  const context = await createVitest("test", {
    root: repo,
    watch: false,
    cache: false,
    allowOnly: false,
    reporters: ["default"],
    include: files.map((file) => file.replace(/[\\*?[\]{}()!+@|]/gu, "\\$&")),
  });
  return { context, version };
}

/** Shared by collection and execution so both load exactly the same cases. */
export const PYTHON_LOADER = `
import importlib, json, os, platform, sys, unittest

target, out = sys.argv[1:]
directory, filename = os.path.split(os.path.abspath(target))
sys.path.insert(0, directory)
loader = unittest.TestLoader()
suite = loader.loadTestsFromModule(
    importlib.import_module(os.path.splitext(filename)[0])
)
if loader.errors:
    sys.exit("\\n".join(loader.errors))
`;

const PYTHON_COLLECTOR = `${PYTHON_LOADER}
def cases(tests):
    for test in tests:
        if isinstance(test, unittest.BaseTestSuite):
            yield from cases(test)
        else:
            yield test.id()

with open(out, "x") as stream:
    json.dump(
        dict(version=platform.python_version(), testIds=list(cases(suite))),
        stream,
    )
`;

async function mapLimited(items, limit, visit) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await visit(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

/**
 * Collect every selected file before anything executes. A file that cannot be
 * loaded is reported by name. All of them are attempted first, so one broken
 * module does not hide the next.
 */
export async function collectOfflineTests({
  repo,
  files,
  directory,
  env,
  deadline,
  signal,
}) {
  mkdirSync(directory, { recursive: true });
  const bySuffix = (suffix) => files.filter((file) => file.endsWith(suffix));
  const nodeFiles = bySuffix(".test.mjs");
  const vitestFiles = bySuffix(".test.ts");
  const pythonFiles = bySuffix(".py");
  // The receipt contract maps all three runners and refuses an absent one.
  // Say so before spending time on a list that cannot be encoded.
  for (const [runner, selected] of Object.entries({
    node: nodeFiles,
    vitest: vitestFiles,
    python: pythonFiles,
  }))
    check(selected.length > 0, `collection.${runner}`, "no_runner_files");
  const failures = [];

  async function collect(name, subject, command) {
    const out = join(directory, `${name}.json`);
    const log = join(directory, `${name}.log`);
    const options = { cwd: repo, env, deadline, signal, log };
    const run = await runBounded(command(out), options);
    if (succeeded(run) && existsSync(out))
      return JSON.parse(readFileSync(out, "utf8"));
    failures.push({ subject, ...run });
    return undefined;
  }

  // All three start together. In sequence, one file that hangs would use up the
  // deadline and be reported along with files that never had a chance to load.
  const [node, vitest, python] = await Promise.all([
    mapLimited(nodeFiles, NODE_COLLECTORS, (file, index) =>
      collect(`node-${index}`, file, (out) => {
        const recorder = pathToFileURL(self);
        recorder.searchParams.set("record", out);
        return [
          process.execPath,
          TRANSFORM_TYPES,
          "--import",
          recorder.href,
          resolve(repo, file),
        ];
      }),
    ),
    collect("vitest", vitestFiles, (out) => [
      process.execPath,
      self,
      JSON.stringify(vitestFiles),
      out,
    ]),
    mapLimited(pythonFiles, 1, (file, index) =>
      collect(`python-${index}`, file, (out) => [
        "python3",
        "-B",
        "-c",
        PYTHON_COLLECTOR,
        file,
        out,
      ]),
    ),
  ]);

  if (failures.length) {
    const stopped = failures.find((run) => run.stopped)?.stopped;
    reject("collection", stopped ?? "collection_failed", { failures });
  }
  // Vitest says nothing about a file that its own configuration leaves out.
  const vitestCollected = new Set(vitest.tests.map(({ file }) => file));
  const empty = [
    ...nodeFiles.filter((_, index) => !node[index].children.length),
    ...vitestFiles.filter((file) => !vitestCollected.has(file)),
    ...pythonFiles.filter((_, index) => !python[index].testIds.length),
  ];
  if (empty.length) reject("collection", "no_cases", { files: empty });

  return {
    tests: [
      ...collectNodeTestIdentities(node, nodeFiles, { cwd: repo }),
      ...vitest.tests,
      ...pythonFiles.flatMap((file, index) =>
        collectPythonTestIdentities(file, python[index].testIds),
      ),
    ],
    pythonTestIds: new Map(
      pythonFiles.map((file, index) => [file, python[index].testIds]),
    ),
    versions: {
      node: agreedVersion(
        "node",
        node.map((row) => row.version),
      ),
      vitest: vitest.version,
      python: agreedVersion(
        "python",
        python.map((row) => row.version),
      ),
    },
  };
}

// ---------------------------------------------------------------------
// Child side. `node:test` is replaced by a recorder for the test file and
// everything it loads. Suite bodies run, because they declare the cases. Case
// bodies and hooks are never called.
// ---------------------------------------------------------------------

const RECORDER = "voice-offline-recorder:node-test";
const RECORDER_KEY = Symbol.for("drts.voice-audio.offline-recorder");

function createRecorder() {
  const root = [];
  const pending = [];
  const parent = new AsyncLocalStorage();

  // Same argument handling as Node 22's createSubtest and Test constructor.
  function declaration(name, options, fn) {
    if (typeof name === "function") fn = name;
    else if (name !== null && typeof name === "object") {
      fn = options;
      options = name;
    } else if (typeof options === "function") fn = options;
    const label =
      options !== null && typeof options === "object"
        ? { name, ...options }.name
        : name;
    const body = typeof fn === "function" ? fn : undefined;
    return {
      name:
        typeof label === "string" && label !== ""
          ? label
          : body?.name || "<anonymous>",
      body,
    };
  }
  const attach = (item) => (parent.getStore() ?? root).push(item);
  const withModes = (declare) =>
    Object.assign(declare, {
      only: (...args) => declare(...args),
      skip: (...args) => declare(...args),
      todo: (...args) => declare(...args),
    });

  const test = withModes((...args) => {
    attach({ type: "test", name: declaration(...args).name });
    return Promise.resolve();
  });
  // A skipped suite is still opened. Node then reports nothing for its cases,
  // so the plan lists them as missing instead of silently shrinking.
  const suite = withModes((...args) => {
    const { name, body } = declaration(...args);
    const children = [];
    attach({ type: "suite", name, children });
    const context = { name, signal: new AbortController().signal };
    const opened = parent.run(children, () => body?.(context));
    pending.push(opened);
    return Promise.resolve(opened).then(() => undefined);
  });
  const hook = () => {};
  const overrides = {
    test,
    it: test,
    describe: suite,
    suite,
    only: test.only,
    skip: test.skip,
    todo: test.todo,
    before: hook,
    after: hook,
    beforeEach: hook,
    afterEach: hook,
    run: () => reject("collection", "run_during_collection"),
  };
  const api = { ...nodeTest, ...overrides };
  delete api.default;
  api.default = Object.assign(test, api);

  return {
    api,
    async children() {
      // Opening an async suite can add more suites, so drain by index.
      for (let index = 0; index < pending.length; index += 1)
        await pending[index];
      return root;
    },
  };
}

// Preloaded with `--import`, so the test file stays the main module exactly as
// under `node --test`. capture-window-validation.test.mjs registers nothing
// unless `import.meta.main` is true.
function recordRegistrations(file, out) {
  const main = pathToFileURL(realpathSync(file)).href;
  const recorder = createRecorder();
  const save = async () => {
    const version = process.version;
    const children = await recorder.children();
    writeFileSync(out, JSON.stringify({ version, file, children }), {
      flag: "wx",
    });
  };
  // Called by the last statement of the file. One that exits early never gets
  // here and leaves no output, which the controller treats as a failure. One
  // that leaves handles open for a skipped hook to close still ends.
  const loaded = () =>
    save().then(
      () => process.exit(0),
      (error) => {
        console.error(error);
        process.exit(1);
      },
    );
  globalThis[RECORDER_KEY] = { api: recorder.api, loaded };
  const shared = `globalThis[Symbol.for(${JSON.stringify(RECORDER_KEY.description)})]`;
  const names = Object.keys(nodeTest).filter((name) => name !== "default");
  registerHooks({
    resolve: (specifier, context, next) =>
      specifier === "node:test"
        ? { url: RECORDER, format: "module", shortCircuit: true }
        : next(specifier, context),
    load(url, context, next) {
      if (url === RECORDER)
        return {
          format: "module",
          shortCircuit: true,
          source: `export const { ${names.join(", ")} } = ${shared}.api;
export default ${shared}.api.default;
`,
        };
      const result = next(url, context);
      if (url !== main) return result;
      const source = Buffer.from(result.source).toString("utf8");
      return { ...result, source: `${source}\n;${shared}.loaded();\n` };
    },
  });
}

async function collectVitestFiles(files) {
  const { context, version } = await openVitest(process.cwd(), files);
  const { testModules, unhandledErrors } = await context.collect();
  const errors = [
    ...unhandledErrors,
    ...testModules.flatMap((module) => module.errors()),
  ];
  for (const error of errors) console.error(error);
  check(errors.length === 0, "vitest", "collection_error");
  const tests = collectVitestTestIdentities(testModules);
  await context.close();
  return { version, tests };
}

const recordTo = new URL(import.meta.url).searchParams.get("record");
if (recordTo) {
  recordRegistrations(process.argv[1], recordTo);
} else if (process.argv[1] && resolve(process.argv[1]) === self) {
  const [files, out] = process.argv.slice(2);
  collectVitestFiles(JSON.parse(files)).then(
    (collected) => {
      writeFileSync(out, JSON.stringify(collected), { flag: "wx" });
      process.exit(0);
    },
    (error) => {
      console.error(error);
      process.exit(1);
    },
  );
}
