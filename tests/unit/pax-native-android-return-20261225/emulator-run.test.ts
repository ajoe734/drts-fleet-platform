/**
 * The parts of the Android emulator check that can be judged without one.
 *
 * REAL: run-emulator.sh's own functions, the certificates it makes, the local
 * service answering over TLS, and the receipt. SIMULATED: `adb`, with the few
 * commands of the Android image that are used here. The hosted workflow covers
 * the App itself.
 *
 * The scenarios and request checks are tested with the iPhone ones, in
 * tests/unit/pax-native-ios-return-20261224.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect } from "node:tls";
import { runInNewContext } from "node:vm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

interface Event {
  seq: number;
  scenario: string;
  caller: string;
  path: string;
}
interface LocalServiceModule {
  HOSTS: Record<string, string>;
  REFUSED_HOSTS: string[];
  SCENARIOS: Record<string, { acceptance: string }>;
  buildReceipt(input: {
    build: object;
    ui: Record<string, string>;
    events: Event[];
    platform?: string;
  }): any;
}

// Not a dependency of the workspace itself; eslint brings it.
const load = createRequire(import.meta.url);
const yaml = createRequire(load.resolve("eslint/package.json"))("js-yaml");

const ROOT = path.resolve(__dirname, "../../..");
const ANDROID = "tests/e2e/pax-native-android-return";
const IPHONE = "tests/e2e/pax-native-ios-return";
const WORKFLOW = ".github/workflows/passenger-android-return-emulator.yml";
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const script = read(`${ANDROID}/run-emulator.sh`);
const { HOSTS, REFUSED_HOSTS, SCENARIOS, buildReceipt } = (await import(
  "../../e2e/pax-native-ios-return/local-service.mjs" as string
)) as LocalServiceModule;
const NAMES = [...Object.values(HOSTS), ...REFUSED_HOSTS];

let work: string;
const temporary = () => mkdtempSync(path.join(tmpdir(), "pax-android-return-"));
beforeEach(() => {
  work = temporary();
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function stub(name: string, body: string) {
  const bin = path.join(work, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path.join(bin, name), 0o755);
}
/** Loads the script as the workflow does and calls its own functions. */
function run(
  commands: string,
  env: Record<string, string> = {},
  input = "",
  directory = work,
) {
  const result = spawnSync(
    "bash",
    ["-c", `source ${ANDROID}/run-emulator.sh\n${commands}`],
    {
      cwd: ROOT,
      encoding: "utf8",
      input,
      env: {
        PATH: `${path.join(directory, "bin")}:${process.env.PATH}`,
        HOME: directory,
        PAX_ANDROID_RETURN_ALLOW_LOCAL: "1",
        PAX_ANDROID_WORK_DIR: directory,
        ...env,
      },
    },
  );
  return { status: result.status, text: result.stdout + result.stderr };
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
/** Makes certificates in a directory of their own and serves with them. */
async function startService() {
  const directory = temporary();
  expect(run("make_certificates", {}, "", directory)).toMatchObject({
    status: 0,
  });
  const tls = (file: string) => path.join(directory, "tls", file);
  const port = await freePort();
  const service = spawn(
    process.execPath,
    [`${IPHONE}/local-service.mjs`, "serve"],
    {
      cwd: ROOT,
      env: {
        PAX_IOS_TLS_PORT: String(port),
        PAX_IOS_WEB_PORT: "9",
        PAX_IOS_UPSTREAM_PORT: String(await freePort()),
        PAX_IOS_CONTROL_PORT: String(await freePort()),
        PAX_IOS_TLS_CERT: tls("app-server.pem"),
        PAX_IOS_TLS_KEY: tls("app-server.key"),
        PAX_IOS_TLS_BROWSER_CERT: tls("browser-server.pem"),
        PAX_IOS_TLS_BROWSER_KEY: tls("browser-server.key"),
      },
    },
  );
  await new Promise((resolve) => service.stdout.once("data", resolve));
  return { directory, port, service };
}
type Service = Awaited<ReturnType<typeof startService>>;
function stopService({ directory, service }: Service) {
  service.kill();
  rmSync(directory, { recursive: true, force: true });
}

let own: Service;
let another: Service;
beforeAll(async () => {
  [own, another] = await Promise.all([startService(), startService()]);
});
afterAll(() => [own, another].forEach(stopService));

describe("nothing leaves the runner", () => {
  const RELAY = `const s = require("net").connect(+process.argv[1], "127.0.0.1");
process.stdin.pipe(s).pipe(process.stdout);`;
  const asked = () => readFileSync(path.join(work, "asked"), "utf8").trim();

  beforeEach(() => {
    writeFileSync(path.join(work, "app-ca-name"), "0a1b2c3d.0\n");
    symlinkSync(path.join(own.directory, "tls"), path.join(work, "tls"));
    // Android 13's image has no curl, wget or openssl.
    stub(
      "adb",
      `last="\${*: -1}"
case "$last" in
  *zygote64*) exit "\${APPS_DO_NOT_SEE_IT:-0}" ;;
  "ping "*)
    name="\${last% 2>&1}"; name="\${name##* }"
    address=10.0.2.2
    if [[ "$name" == "\${OUTSIDE:-}" ]]; then address=203.0.113.9; fi
    if [[ "$name" == "\${UNKNOWN:-}" ]]; then echo "ping: unknown host $name"; exit 2; fi
    echo "PING $name ($address) 56(84) bytes of data."
    exit 1 ;;
  "nc "*" 443")
    [[ "$*" == "shell -T "* ]] || exit 9
    name="\${last% 443}"; name="\${name##* }"
    echo "$name" >> "${work}/asked"
    if [[ "$name" == "\${SILENT:-}" ]]; then exit 1; fi
    port=${own.port}
    if [[ "$name" == "\${ANOTHER:-}" ]]; then port=${another.port}; fi
    exec node -e '${RELAY}' "$port" ;;
  *) echo "/system/bin/sh: \${last%% *}: inaccessible or not found" >&2; exit 127 ;;
esac`,
    );
    // Reached only if the App were about to be built.
    stub("pnpm", `touch "${work}/built"; exit 1`);
  });

  it("asks the emulator for every name the checks know", () => {
    const { status, text } = run("check_host_names");
    expect(text).toContain("Every host name answers from this runner.");
    expect(status).toBe(0);
    expect(asked().split("\n")).toEqual(NAMES);
  });

  it.each(NAMES)("does not build the App when %s is elsewhere", (name) => {
    const { status, text } = run("build_app", { OUTSIDE: name });
    expect(status).not.toBe(0);
    expect(text).toContain(`${name} resolves to 203.0.113.9 instead`);
    expect(existsSync(path.join(work, "built"))).toBe(false);
    // Nor is that machine, or any other, contacted.
    expect(existsSync(path.join(work, "asked"))).toBe(false);
  });

  it("does not build when a name is unknown or silent, or apps do not get the files", () => {
    const refuses = (env: Record<string, string>, reason: string) => {
      const { status, text } = run("build_app", env);
      expect(status).not.toBe(0);
      expect(text).toContain(reason);
      expect(existsSync(path.join(work, "built"))).toBe(false);
    };
    const name = HOSTS.cardSdk!;
    refuses({ UNKNOWN: name }, `${name} resolves to nothing instead`);
    refuses({ SILENT: name }, `${name} does not answer over HTTPS`);
    refuses({ APPS_DO_NOT_SEE_IT: "1" }, "do not get the host names");
  });

  it("does not build when a server without this run's certificate answers", () => {
    const { status, text } = run("build_app", { ANOTHER: HOSTS.cardSdk! });
    expect(status).not.toBe(0);
    expect(text).toContain("unable to verify the first certificate");
    expect(text).toContain(`${HOSTS.cardSdk} does not answer over HTTPS`);
    expect(existsSync(path.join(work, "built"))).toBe(false);
  });

  it("refuses to change a machine that is not a GitHub runner", () => {
    const { status, text } = run("", { PAX_ANDROID_RETURN_ALLOW_LOCAL: "" });
    expect(status).toBe(2);
    expect(text).toContain("PAX_ANDROID_RETURN_ALLOW_LOCAL=1");
  });
});

describe("the App and the browser trust different certificates", () => {
  /** Resolves to null when the certificate is trusted for that name. */
  const problem = (port: number, name: string, ca: string) =>
    new Promise<string | null>((resolve) => {
      const socket = connect(
        {
          host: "127.0.0.1",
          port,
          servername: name,
          ca: readFileSync(path.join(own.directory, "tls", ca)),
        },
        () => {
          socket.destroy();
          resolve(null);
        },
      );
      socket.on("error", (error) => resolve(error.message));
    });

  it("gives each name a certificate that only its reader trusts", async () => {
    const { directory, port } = own;
    // Nothing else can be issued with them.
    expect(
      readdirSync(path.join(directory, "tls")).filter((file) =>
        /-ca\.key/.test(file),
      ),
    ).toEqual([]);

    const inBrowser = [HOSTS.web, HOSTS.threeDs, HOSTS.login];
    for (const name of NAMES) {
      const [own, other] = inBrowser.includes(name)
        ? ["browser-ca.pem", "app-ca.pem"]
        : ["app-ca.pem", "browser-ca.pem"];
      expect(await problem(port, name, own!), name).toBeNull();
      expect(await problem(port, name, other!), name).not.toBeNull();
      expect(await problem(port, name, "both-ca.pem"), name).toBeNull();
    }
  }, 30_000);

  it("hands both to the service and changes no setting of the App", () => {
    for (const name of ["CERT", "KEY", "BROWSER_CERT", "BROWSER_KEY"])
      expect(script).toMatch(new RegExp(`^export PAX_IOS_TLS_${name}=`, "m"));
    expect(script).not.toMatch(/network_security_config|cleartext/i);
  });
});

describe("a cold start needs Android's own word that the App ended", () => {
  const app = "com.cctechsupport.drts.passenger";
  const line = (tag: string, name = app) =>
    `12-25 01:02:03.004  612  640 I ${tag}: [0,4242,10190,${name},next-top-activity,{${app}/${app}.MainActivity}]`;
  const start = line("am_proc_start");
  const kill = `12-25 01:02:04.004  612  640 I am_kill : [0,4242,${app},700,stop ${app} due to from pid 5151]`;
  const restarted = (...lines: string[]) =>
    run("was_restarted", {}, `${lines.join("\n")}\n`).status === 0;

  it("accepts only started, ended and started again, in this order", () => {
    expect(restarted(start, kill, start)).toBe(true);
    expect(restarted(kill, start, kill, start)).toBe(true);
    expect(restarted(start)).toBe(false);
    expect(restarted(start, kill)).toBe(false);
    // Ending the App left by the scenario before is not enough.
    expect(restarted(kill, start)).toBe(false);
    expect(restarted("")).toBe(false);
  });

  it("does not count another process", () => {
    const other = line("am_proc_start", `${app}:background`);
    expect(restarted(start, kill, other)).toBe(false);
  });
});

describe("the receipt of an Android run", () => {
  const ui = Object.fromEntries(
    Object.keys(SCENARIOS).map((name) => [name, "passed"]),
  );
  const build = { commit: "b".repeat(40), android: { release: "13" } };
  const receipt = (events: Event[] = []) =>
    buildReceipt({ build, ui, events, platform: "android" });

  it("never claims a phone, a store signature or ECPay", () => {
    expect(receipt()).toMatchObject({
      task: "PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-6",
      parentTask: "PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123",
      environment: "android_emulator",
      ...build,
      signing: { releaseKey: false, googlePlay: false },
      // Screens alone are not enough: the server saw nothing here.
      passed: false,
    });
    expect(receipt().notVerified).toEqual({
      physicalDevice: "unverified",
      releaseSigning: "unverified",
      ecpayStage: "unverified",
      googleRegistration: "unverified",
      production: "unverified",
    });
  });

  it("lists every shared scenario and none as skipped", () => {
    const { scenarios } = receipt();
    expect(scenarios.map((one: { scenario: string }) => one.scenario)).toEqual(
      Object.keys(SCENARIOS),
    );
    const missing = buildReceipt({
      build,
      ui: {},
      events: [],
      platform: "android",
    });
    for (const one of missing.scenarios)
      expect(one).toMatchObject({ screen: "not_run", passed: false });
  });

  it("says where the App opened only when Android ended it", () => {
    const observed = (...marks: string[]) =>
      receipt(
        marks.map((mark, index) => ({
          seq: index + 1,
          scenario: "observe_system_ended_app",
          caller: "flow",
          path: mark,
        })),
      ).observations.afterAndroidEndedTheApp;
    expect(observed()).toBe("not_observed");
    expect(observed("system_ended_home")).toBe("not_observed");
    expect(observed("system_ended_home", "app_restarted")).toBe("home");
    expect(observed("system_ended_payment", "app_restarted")).toBe(
      "payment_methods",
    );
  });

  it("leaves the iPhone receipt as it was", () => {
    const iphone = buildReceipt({ build: {}, ui, events: [] });
    expect(iphone).toMatchObject({
      task: "PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-5",
      environment: "ios_simulator",
      google: {
        task: "PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123-DEV",
      },
    });
    expect(iphone.observations).toEqual({
      coldLoginLinkShowsUnmatchedRoute: false,
    });
    expect(Object.keys(iphone.notVerified)).toEqual([
      "physicalDevice",
      "ecpayStage",
      "googleRegistration",
      "production",
    ]);
    expect(() =>
      buildReceipt({ build: {}, ui, events: [], platform: "windows" }),
    ).toThrow("unknown platform");
  });
});

type Command = string | Record<string, any>;
interface Step {
  kind: string;
  value: any;
}
/** The steps one scenario runs, as Maestro picks them. */
function stepsOf(file: string, scenario: string): Step[] {
  const commands = yaml.loadAll(read(file))[1] as Command[];
  const pick = (list: Command[]): Step[] =>
    list.flatMap((command) => {
      if (typeof command === "string") return [{ kind: command, value: null }];
      const [kind, value] = Object.entries(command)[0]!;
      if (kind !== "runFlow") return [{ kind, value }];
      const condition = value.when.true as string | undefined;
      const runs =
        condition === undefined ||
        runInNewContext(condition.slice(2, -1), { SCENARIO: scenario });
      return runs ? pick(value.commands) : [];
    });
  return pick(commands);
}

describe("the Android flow asks for the same results as the iPhone flow", () => {
  const android = (name: string) =>
    stepsOf(`${ANDROID}/return-flow.yaml`, name);
  const iphone = (name: string) => stepsOf(`${IPHONE}/return-flow.yaml`, name);
  const judged = (steps: Step[]) =>
    steps.filter(({ kind }) =>
      [
        "assertVisible",
        "assertNotVisible",
        "extendedWaitUntil",
        "evalScript",
      ].includes(kind),
    );

  it.each(Object.keys(SCENARIOS))(
    "%s: same screens, markers and time limits, in the same order",
    (name) => {
      expect(judged(android(name)).length).toBeGreaterThan(3);
      expect(judged(android(name))).toEqual(judged(iphone(name)));
    },
  );

  it("answers no iPhone question and makes no step optional", () => {
    const flow = read(`${ANDROID}/return-flow.yaml`);
    expect(flow).not.toMatch(/optional:/);
    for (const name of [...Object.keys(SCENARIOS), "observe_cold_login_link"])
      for (const { kind, value } of android(name))
        if (kind === "tapOn")
          expect(["Open", "Continue", "Cancel"]).not.toContain(value);
  });

  it("closes the browser with Chrome's own button", () => {
    const steps = android("closed_browser");
    const close = steps.findIndex(
      ({ value }) => value?.id === "com.android.chrome:id/close_button",
    );
    expect(steps[close - 1]!.value).toContain("/mark/close_browser");
  });

  it("ends the App while the 3DS page is open, then returns from that page", () => {
    const steps = android("cold_start_signed_in");
    const after = steps.slice(
      steps.findIndex(({ kind }) => kind === "stopApp"),
    );
    expect(after[1]).toEqual({ kind: "tapOn", value: "完成驗證" });
    expect(after.map(({ kind }) => kind)).not.toContain("launchApp");
    const observed = android("observe_system_ended_app").map(
      ({ kind }) => kind,
    );
    expect(observed).toContain("killApp");
    expect(observed).not.toContain("stopApp");
  });
});

describe("the workflow and the script", () => {
  it("runs on a standard Linux runner without secrets, EAS or loose versions", () => {
    const settings = read(WORKFLOW).replace(/^\s*#.*$/gm, "");
    expect(settings).toMatch(/^on:\n {2}pull_request:\n {4}paths:$/m);
    expect(settings).not.toMatch(/workflow_dispatch|pull_request_target/);
    expect(settings).toMatch(/^permissions:\n {2}contents: read\n$/m);
    expect(settings.match(/permissions:/g)).toHaveLength(1);
    expect(settings.match(/runs-on: .+/g)).toEqual(["runs-on: ubuntu-24.04"]);
    expect(settings).toContain("if: ${{ !github.event.repository.private }}");
    expect(settings).toMatch(/timeout-minutes: \d+/);
    for (const action of settings.match(/uses: .+/g)!)
      expect(action).toMatch(/^uses: [\w./-]+@[0-9a-f]{40} # v[\d.]+$/);
    for (const text of [settings, script]) {
      expect(text).not.toMatch(/secrets\.|GITHUB_TOKEN|EXPO_TOKEN/);
      expect(text).not.toMatch(/eas-cli|\beas (build|env)/);
      expect(text).not.toMatch(/\.jks|KEYSTORE|google-services/i);
    }
    const steps = [...settings.matchAll(/run: \$RUN (\S+)/g)].map((m) => m[1]);
    expect(steps).toEqual(["build-web", "start", "build-app", "test", "stop"]);
  });

  it("runs whenever the iPhone check does", () => {
    const pathsOf = (file: string) =>
      [...read(file).matchAll(/^ {6}- (\S+)$/gm)].map((match) => match[1]!);
    const own = pathsOf(WORKFLOW);
    for (const entry of pathsOf(
      ".github/workflows/passenger-ios-return-simulator.yml",
    ).filter((one) => !one.startsWith(".github/")))
      expect(own).toContain(entry);
    expect(own).toEqual(expect.arrayContaining([WORKFLOW, `${ANDROID}/**`]));
  });

  it("builds the App with the same settings and Maestro as the iPhone check", () => {
    const settingsOf = (text: string) =>
      text
        .match(
          /^\s*export (EAS_BUILD_PROFILE|EXPO_PUBLIC_\w+)=\S+|^MAESTRO_\w+=\S+/gm,
        )!
        .map((line) => line.trim());
    const own = settingsOf(script);
    expect(own).toEqual(settingsOf(read(`${IPHONE}/run-simulator.sh`)));
    expect(own).toContain("export EXPO_PUBLIC_PASSENGER_MODE=configured");
    expect(script).toContain(":app:assembleRelease");
  });
});
