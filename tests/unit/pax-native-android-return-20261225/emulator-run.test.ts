/**
 * The parts of the Android emulator check that can be judged without one.
 *
 * REAL: run-emulator.sh's own functions, the certificates it makes, the local
 * service answering over TLS, and the receipt. SIMULATED: `adb`, with the few
 * commands of the Android image that are used here. What the script asks about
 * /proc runs as written, in this machine's shell and on files made here. The
 * hosted workflow covers the App itself.
 *
 * The request checks, those of Android's own scenarios too, are tested in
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
  ANDROID_SCENARIOS: Record<string, { acceptance: string }>;
  scenariosOf(platform?: string): string[];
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
const {
  HOSTS,
  REFUSED_HOSTS,
  SCENARIOS,
  ANDROID_SCENARIOS,
  scenariosOf,
  buildReceipt,
} = (await import(
  "../../e2e/pax-native-ios-return/local-service.mjs" as string
)) as LocalServiceModule;
const ANDROID_NAMES = scenariosOf("android");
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

  const PUSHED = "10.0.2.2 every.name.test\n";
  const IMAGE_OWN = "127.0.0.1 localhost\n";
  interface Process {
    pid: number;
    parent: number;
    hosts?: string;
    certificate?: string | null;
  }
  // A number that starts with 1, as init's own does.
  const zygote: Process = { pid: 1301, parent: 1 };
  // A new app until it gets its own name. It sees what it must not be asked for.
  const newApp: Process = {
    pid: 4242,
    parent: zygote.pid,
    hosts: IMAGE_OWN,
    certificate: null,
  };
  /** What `pidof zygote64` returns, in this order, and what each of them sees. */
  function zygotes(...processes: Process[]) {
    const proc = path.join(work, "proc");
    rmSync(proc, { recursive: true, force: true });
    for (const { pid, parent, hosts, certificate } of processes) {
      const seen = path.join(proc, `${pid}/root/system/etc`);
      mkdirSync(path.join(seen, "security/cacerts"), { recursive: true });
      writeFileSync(
        path.join(proc, `${pid}/status`),
        `Name:\tzygote64\nTgid:\t${pid}\nPid:\t${pid}\nPPid:\t${parent}\nTracerPid:\t0\n`,
      );
      writeFileSync(path.join(seen, "hosts"), hosts ?? PUSHED);
      if (certificate !== null)
        writeFileSync(
          path.join(seen, "security/cacerts/0a1b2c3d.0"),
          certificate ?? readFileSync(path.join(work, "tls/app-ca.pem")),
        );
    }
    writeFileSync(
      path.join(work, "pids"),
      processes.map(({ pid }) => pid).join(" "),
    );
  }

  beforeEach(() => {
    writeFileSync(path.join(work, "app-ca-name"), "0a1b2c3d.0\n");
    symlinkSync(path.join(own.directory, "tls"), path.join(work, "tls"));
    mkdirSync(path.join(work, "phone"));
    writeFileSync(path.join(work, "phone/hosts"), PUSHED);
    writeFileSync(
      path.join(work, "phone/app-ca.pem"),
      readFileSync(path.join(work, "tls/app-ca.pem")),
    );
    zygotes(zygote);
    // As in Android: all numbers on one line, and a failure when there is none.
    stub(
      "pidof",
      `[[ "$*" == zygote64 && -s "${work}/pids" ]] && echo "$(cat "${work}/pids")"`,
    );
    // Android 13's image has no curl, wget or openssl.
    stub(
      "adb",
      `last="\${*: -1}"
case "$last" in
  *"pidof "* | */proc/*)
    if [[ -n "\${APPS_DO_NOT_SEE_IT:-}" ]]; then
      echo "${IMAGE_OWN.trim()}" > "${work}/proc/${zygote.pid}/root/system/etc/hosts"
    fi
    # Only the two directories are replaced; the rest runs as the script sent it.
    last="\${last//"/proc/"/"${work}/proc/"}"
    exec sh -c "\${last//"/data/local/tmp/pax/"/"${work}/phone/"}" ;;
  "ping "*)
    name="\${last% 2>&1}"; name="\${name##* }"
    address=10.0.2.2
    if [[ "$name" == "\${OUTSIDE:-}" ]]; then address=203.0.113.9; fi
    if [[ "$name" == "\${UNKNOWN:-}" ]]; then echo "ping: unknown host $name"; exit 2; fi
    # The first answers after a start, before Android is connected.
    if [[ "$(cat "${work}/pings" 2>/dev/null | wc -l)" -lt "\${NOT_CONNECTED_FOR:-0}" ]]; then
      echo "$name" >> "${work}/pings"
      echo "connect: Network is unreachable"; exit 2
    fi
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
  }, 30_000);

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
    refuses({ UNKNOWN: name }, `(ping: unknown host ${name})`);
    refuses({ SILENT: name }, `${name} does not answer over HTTPS`);
    refuses({ APPS_DO_NOT_SEE_IT: "1" }, "do not get the host names");
  });

  it.each([
    ["before", [newApp, zygote]],
    ["after", [zygote, newApp]],
  ])(
    "asks zygote itself when a new app is listed %s it",
    (_, processes) => {
      zygotes(...processes);
      const { status, text } = run("check_host_names");
      expect(text).toContain("Every host name answers from this runner.");
      expect(status).toBe(0);
    },
    30_000,
  );

  it("does not mind a new app that is gone before it is looked at", () => {
    zygotes(newApp, zygote);
    rmSync(path.join(work, "proc", String(newApp.pid)), { recursive: true });
    const { status, text } = run("check_host_names");
    expect(text).toContain("Every host name answers from this runner.");
    expect(status).toBe(0);
  }, 30_000);

  it.each<[string, Process[], string]>([
    ["nothing is called zygote64", [], "found: none"],
    ["only a new app is", [newApp], "found: none"],
    [
      "init started two",
      [zygote, { pid: 1302, parent: 1 }],
      "found: 1301 1302",
    ],
  ])("does not build the App when %s", (_, processes, found) => {
    zygotes(...processes);
    const { status, text } = run("build_app");
    expect(status).not.toBe(0);
    expect(text).toContain(`one zygote64 started by init, ${found}`);
    expect(existsSync(path.join(work, "built"))).toBe(false);
    expect(existsSync(path.join(work, "asked"))).toBe(false);
  });

  it.each<[string, Partial<Process>]>([
    ["other host names", { hosts: IMAGE_OWN }],
    ["another certificate", { certificate: "another\n" }],
    ["no certificate", { certificate: null }],
  ])("does not build the App when zygote sees %s", (_, seen) => {
    // What the new app sees is right, and does not count.
    zygotes({ pid: 4242, parent: zygote.pid }, { ...zygote, ...seen });
    const { status, text } = run("build_app");
    expect(status).not.toBe(0);
    expect(text).toContain(
      "apps in the emulator do not get the host names or the certificate",
    );
    expect(text).not.toContain("started by init");
    expect(existsSync(path.join(work, "built"))).toBe(false);
    expect(existsSync(path.join(work, "asked"))).toBe(false);
  });

  it("waits until the emulator is connected before it asks for a name", () => {
    const env = { NOT_CONNECTED_FOR: "2" };
    // Asked too early, a name in the hosts file has no address either.
    expect(run("check_host_names", env).text).toContain(
      "resolves to nothing instead of this runner (connect: Network is unreachable)",
    );
    rmSync(path.join(work, "pings"));
    const wait = `wait_for "the emulator's network"`;
    const { status, text } = run(
      `${wait} 5 is_connected && check_host_names`,
      env,
    );
    expect(text).toContain("Every host name answers from this runner.");
    expect(status).toBe(0);
    rmSync(path.join(work, "pings"));
    expect(run(`${wait} 1 is_connected`, env).text).toContain(
      "the emulator's network did not become ready",
    );
    // The start itself waits, before anything asks for a name.
    expect(
      readFileSync(path.join(ROOT, ANDROID, "run-emulator.sh"), "utf8"),
    ).toMatch(
      /is_root\n +wait_for "the emulator's network" 60 is_connected\n\}/,
    );
  }, 30_000);

  it("starts Chrome again after telling it to skip its welcome screens", () => {
    stub(
      "adb",
      `echo "$*" >> "${work}/adb"
if [[ "$*" == *resolve-activity* ]]; then echo com.android.chrome/.Main; fi`,
    );
    expect(run("prepare_phone")).toMatchObject({ status: 0 });
    const log = readFileSync(path.join(work, "adb"), "utf8");
    const written = log.indexOf("> /data/local/tmp/chrome-command-line");
    expect(written).toBeGreaterThan(-1);
    expect(
      log.indexOf("shell am force-stop com.android.chrome"),
    ).toBeGreaterThan(written);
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

describe("the services start whatever else runs on the runner", () => {
  const rules = () =>
    readFileSync(path.join(work, "sudo"), "utf8").trim().split("\n");
  /** The real service and web server program; only `sudo` is replaced. */
  async function startServices(settings = "") {
    const web = path.join(work, "repo/apps/passenger-app-web/.next/standalone");
    mkdirSync(path.join(web, "apps/passenger-app-web"), { recursive: true });
    writeFileSync(
      path.join(web, "apps/passenger-app-web/server.js"),
      `require("node:http").createServer((_, answer) => answer.end())
        .listen(process.env.PORT, process.env.HOSTNAME);`,
    );
    stub("sudo", `echo "$*" >> "${work}/sudo"`);
    const [webPort, upstream, control, tls] = await Promise.all(
      [0, 0, 0, 0].map(freePort),
    );
    return run(`
      export PAX_IOS_WEB_PORT=${webPort} PAX_IOS_UPSTREAM_PORT=${upstream}
      export PAX_IOS_CONTROL_PORT=${control}
      # Without a port of its own the service would take 443.
      [[ -z "\${PAX_IOS_TLS_PORT:-}" ]] || export PAX_IOS_TLS_PORT=${tls}
      CONTROL="http://127.0.0.1:${control}"
      make_certificates
      REPO="${work}/repo"
      ${settings}
      start_services`);
  }
  // Stops what was started, also when a test failed.
  afterEach(() => run("stop"));

  it("sends the emulator's port 443 to a port of its own", async () => {
    // An ordinary user cannot open 443, as when another program has it.
    expect(await startServices()).toMatchObject({ status: 0 });
    const [rule] = rules();
    expect(rules()).toHaveLength(1);
    // Only this machine's connections to itself; downloads keep their port.
    expect(rule).toMatch(
      /^iptables -w -t nat -I OUTPUT -o lo -d 127\.0\.0\.1 -p tcp --dport 443 -j REDIRECT --to-ports \d+$/,
    );
    const port = Number(rule!.split(" ").at(-1));
    const trusted = await new Promise((resolve) => {
      const socket = connect(
        {
          host: "127.0.0.1",
          port,
          servername: HOSTS.api,
          ca: readFileSync(path.join(work, "tls/app-ca.pem")),
        },
        () => resolve(socket.authorized),
      );
      socket.on("error", (error) => resolve(error.message));
    });
    expect(trusted).toBe(true);

    const stop = `export PAX_IOS_TLS_PORT=${port}; stop`;
    expect(run(stop)).toMatchObject({ status: 0 });
    expect(rules()).toEqual([rule, rule!.replace(" -I ", " -D ")]);
    // Nothing is left to undo.
    expect(run(stop)).toMatchObject({ status: 0 });
    expect(rules()).toHaveLength(2);
  }, 60_000);

  it("shows why a service did not start", async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "::", resolve));
    const { port } = taken.address() as AddressInfo;
    const { status, text } = await startServices(
      `export PAX_IOS_TLS_PORT=${port}; sleep() { :; }`,
    );
    taken.close();
    expect(status).not.toBe(0);
    expect(text).toContain("local service did not become ready");
    expect(text).toContain(`address already in use :::${port}`);
  }, 60_000);

  it("keeps Android's log of the start, with or without the return page", () => {
    stub(
      "adb",
      `if [[ "$*" == "logcat -b events -d" ]]; then
  echo "I am_proc_start: [0,7,10190,com.android.chrome,broadcast,{x}]"
fi`,
    );
    stub("sleep", "");
    for (const served of [true, false]) {
      stub("curl", `echo '{"served":${served}}'`);
      const { status, text } = run("check_browser");
      expect(status === 0).toBe(served);
      if (!served) expect(text).toContain("Chrome did not open the return");
      const log = path.join(work, "evidence/processes-start.log");
      expect(readFileSync(log, "utf8")).toContain("com.android.chrome");
      rmSync(log);
    }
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
  const activity = (tag: string, name = app, rest = "") =>
    `12-25 01:02:05.004  612  640 I ${tag}: [0,137,12,${name}/.MainActivity${rest}]`;
  const create = activity(
    "wm_create_activity",
    app,
    ",android.intent.action.MAIN,NULL,NULL,268435456",
  );
  // Android writes this for a new screen as well as for an old one.
  const resume = activity("wm_restart_activity");
  const says = (question: string, lines: string[]) =>
    run(question, {}, `${lines.join("\n")}\n`).status === 0;
  const restarted = (...lines: string[]) => says("was_restarted", lines);
  const kept = (...lines: string[]) => says("kept_its_place", lines);

  it("accepts only started, ended and started again, in this order", () => {
    expect(restarted(start, kill, start)).toBe(true);
    expect(restarted(kill, start, kill, start)).toBe(true);
    expect(restarted(start)).toBe(false);
    expect(restarted(start, kill)).toBe(false);
    expect(restarted(start, start)).toBe(false);
    // Ending the App left by the scenario before is not enough.
    expect(restarted(kill, start)).toBe(false);
    expect(restarted("")).toBe(false);
  });

  it("does not count another process", () => {
    const other = line("am_proc_start", `${app}:background`);
    expect(restarted(start, kill, other)).toBe(false);
  });

  it("tells the App's old place from a new one", () => {
    const first = [create, start, resume];
    expect(kept(...first, kill, start, resume)).toBe(true);
    // Force-stopped: Android makes a new screen.
    expect(kept(...first, kill, create, start, resume)).toBe(false);
    // Only the last end counts, and it must be followed by a start.
    expect(
      kept(...first, kill, create, start, resume, kill, start, resume),
    ).toBe(true);
    expect(
      kept(...first, kill, start, resume, kill, create, start, resume),
    ).toBe(false);
    expect(kept(...first, kill, start, resume, kill)).toBe(false);
    expect(kept(...first)).toBe(false);
    const other = activity("wm_restart_activity", "com.android.chrome");
    expect(kept(...first, kill, start, other)).toBe(false);
  });

  it("keeps processes and screens in the log, but nothing a link carries", () => {
    const link = (path: string) =>
      activity(
        "wm_new_intent",
        app,
        `,android.intent.action.VIEW,NULL,drtspassenger://${path}?code=secret&state=other,335544320`,
      );
    const log = [start, link("oauth/callback"), kill, line("wm_task_moved")];
    writeFileSync(path.join(work, "events"), `${log.join("\n")}\n`);
    stub("adb", `cat "${work}/events"`);
    const { text } = run("activity_log");
    expect(text).toContain("drtspassenger://oauth/callback,335544320]");
    expect(text).not.toMatch(/secret|state=/);
    expect(text.trim().split("\n")).toHaveLength(3);
  });
});

describe("the receipt of an Android run", () => {
  const ui = Object.fromEntries(ANDROID_NAMES.map((name) => [name, "passed"]));
  const build = { commit: "b".repeat(40), android: { release: "13" } };
  const receipt = (events: Event[] = []) =>
    buildReceipt({ build, ui, events, platform: "android" });

  it("never claims a phone, a store signature or ECPay", () => {
    expect(receipt()).toMatchObject({
      task: "PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-7",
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

  it("lists every shared scenario and Android's own, and none as skipped", () => {
    const { scenarios } = receipt();
    expect(scenarios.map((one: { scenario: string }) => one.scenario)).toEqual(
      ANDROID_NAMES,
    );
    expect(ANDROID_NAMES).toEqual(
      expect.arrayContaining([
        ...Object.keys(SCENARIOS),
        ...Object.keys(ANDROID_SCENARIOS),
      ]),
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

  it("has no place for a home screen that counts as good enough", () => {
    expect(receipt().observations).toEqual({
      coldLoginLinkShowsUnmatchedRoute: false,
    });
  });

  it("lists the same unverified items as the iPhone receipt and leaves the rest of it as it was", () => {
    const iphone = buildReceipt({ build: {}, ui, events: [] });
    expect(iphone).toMatchObject({
      task: "PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-5",
      environment: "ios_simulator",
      google: {
        task: "PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123-DEV",
      },
    });
    expect(iphone.scenarios).toHaveLength(13);
    expect(iphone.observations).toEqual({
      coldLoginLinkShowsUnmatchedRoute: false,
    });
    expect(iphone.notVerified).toEqual(receipt().notVerified);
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
/** Recursively unpacks `runFlow` wrappers for flat command searches. */
function flattenSteps(steps: Step[]): Step[] {
  return steps.flatMap((step) =>
    step.kind === "runFlow" && Array.isArray(step.value?.commands)
      ? flattenSteps(step.value.commands)
      : [step],
  );
}

/** The steps one scenario runs, as Maestro picks them, preserving `when.visible`. */
function stepsOf(file: string, scenario: string): Step[] {
  const commands = yaml.loadAll(read(file))[1] as Command[];
  const pick = (list: Command[]): Step[] =>
    list.flatMap((command) => {
      if (typeof command === "string") return [{ kind: command, value: null }];
      const [kind, value] = Object.entries(command)[0]!;
      if (kind !== "runFlow") return [{ kind, value }];
      const when = (value?.when ?? {}) as Record<string, any>;
      for (const key of Object.keys(when)) {
        if (key !== "true" && key !== "visible")
          throw new Error(`unsupported runFlow condition key: ${key}`);
      }
      if (when.true !== undefined) {
        const runs = Boolean(
          runInNewContext(String(when.true).slice(2, -1), {
            SCENARIO: scenario,
          }),
        );
        if (!runs) return [];
      }
      const inner = pick(value.commands);
      if (when.visible !== undefined) {
        return [
          {
            kind: "runFlow",
            value: { when: { visible: when.visible }, commands: inner },
          },
        ];
      }
      return inner;
    });
  return pick(commands);
}

/** What reopened_from_recents does after the App is opened again. */
const HOME_PART = "reopened_from_recents_home";

describe("the Android flow asks for the same results as the iPhone flow", () => {
  const android = (name: string) =>
    stepsOf(`${ANDROID}/return-flow.yaml`, name);
  const iphone = (name: string) => stepsOf(`${IPHONE}/return-flow.yaml`, name);
  const JUDGED_KINDS = new Set([
    "assertVisible",
    "assertNotVisible",
    "assertTrue",
    "extendedWaitUntil",
    "evalScript",
  ]);
  const judged = (steps: Step[]): Step[] =>
    steps.flatMap((step) => {
      if (step.kind === "runFlow" && Array.isArray(step.value?.commands)) {
        const inner = judged(step.value.commands);
        return inner.length > 0
          ? [
              {
                kind: "runFlow",
                value: { when: step.value.when, commands: inner },
              },
            ]
          : [];
      }
      return JUDGED_KINDS.has(step.kind) ? [step] : [];
    });

  /** The wait for the question iOS asks the first time a program opens the App. */
  const asked = ({ kind, value }: Step) =>
    kind === "extendedWaitUntil" && /^Open\|/.test(String(value.visible));

  const IOS_CONFIRMATION_SPECS = {
    login_page: {
      heading: "模擬第三方登入",
      triggerId: "auth-oauth-line",
    },
    three_ds_page: {
      heading: "模擬 3DS 驗證（非綠界）",
      triggerId: "payment-verify",
    },
    google_page: {
      heading: "模擬 Google 登入（非 Google）",
      triggerId: "auth-oauth-google",
    },
  } as const;
  type IosConfirmationPage = keyof typeof IOS_CONFIRMATION_SPECS;

  interface VerifiedIosConfirmation {
    page: IosConfirmationPage;
    heading: string;
    triggerId: string;
    timeout: number;
    servedPath: string;
    waitPath: string;
  }

  /**
   * Validates each iOS `Continue|<heading>` confirmation block strictly and
   * separates the iOS-only prompt/served checks from the shared `/wait/<page>`
   * step. Invalid blocks are recorded in `errors` and left unnormalized.
   */
  function splitIosConfirmations(steps: Step[]): {
    confirmations: VerifiedIosConfirmation[];
    shared: Step[];
    errors: string[];
  } {
    const confirmations: VerifiedIosConfirmation[] = [];
    const shared: Step[] = [];
    const errors: string[] = [];

    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i]!;
      const visible = String(step.value?.visible ?? "");
      if (step.kind !== "extendedWaitUntil" || !/^Continue\|/.test(visible)) {
        shared.push(step);
        continue;
      }
      const heading = visible.slice("Continue|".length);
      const entry = (
        Object.entries(IOS_CONFIRMATION_SPECS) as Array<
          [
            IosConfirmationPage,
            (typeof IOS_CONFIRMATION_SPECS)[IosConfirmationPage],
          ]
        >
      ).find(([, spec]) => spec.heading === heading);

      if (!entry) {
        errors.push(`unknown iOS confirmation heading: ${heading}`);
        shared.push(step);
        continue;
      }
      const [page, spec] = entry;
      const blockErrors: string[] = [];
      if (step.value?.timeout !== 90000) {
        blockErrors.push(
          `${page}: expected 90000ms confirmation timeout, got ${String(step.value?.timeout)}`,
        );
      }
      const prev = steps[i - 1];
      const expectedPrev: Step = {
        kind: "tapOn",
        value: { id: spec.triggerId },
      };
      if (JSON.stringify(prev) !== JSON.stringify(expectedPrev)) {
        blockErrors.push(
          `${page}: expected trigger ${JSON.stringify(expectedPrev)}, got ${JSON.stringify(prev)}`,
        );
      }
      const ifContinue = steps[i + 1];
      const expectedIfContinue: Step = {
        kind: "runFlow",
        value: {
          when: { visible: "Continue" },
          commands: [{ kind: "tapOn", value: "Continue" }],
        },
      };
      if (JSON.stringify(ifContinue) !== JSON.stringify(expectedIfContinue)) {
        blockErrors.push(
          `${page}: expected conditional Continue tap, got ${JSON.stringify(ifContinue)}`,
        );
      }
      const servedPath = `/served/${page}`;
      const ifPage = steps[i + 2];
      const expectedIfPage: Step = {
        kind: "runFlow",
        value: {
          when: { visible: spec.heading },
          commands: [
            {
              kind: "evalScript",
              value: `\${output.browserServed = json(http.get(CONTROL + '${servedPath}').body)}`,
            },
            {
              kind: "assertTrue",
              value: "${output.browserServed.served}",
            },
          ],
        },
      };
      if (JSON.stringify(ifPage) !== JSON.stringify(expectedIfPage)) {
        blockErrors.push(
          `${page}: expected served verification for ${servedPath}, got ${JSON.stringify(ifPage)}`,
        );
      }
      const waitPath = `/wait/${page}`;
      const waitStep = steps[i + 3];
      const expectedWait: Step = {
        kind: "evalScript",
        value: `\${output.browserPage = json(http.get(CONTROL + '${waitPath}').body)}`,
      };
      if (JSON.stringify(waitStep) !== JSON.stringify(expectedWait)) {
        blockErrors.push(
          `${page}: expected wait step for ${waitPath}, got ${JSON.stringify(waitStep)}`,
        );
      }
      const assertWait = steps[i + 4];
      const expectedAssertWait: Step = {
        kind: "assertTrue",
        value: "${output.browserPage.served}",
      };
      if (JSON.stringify(assertWait) !== JSON.stringify(expectedAssertWait)) {
        blockErrors.push(
          `${page}: expected wait served assertion, got ${JSON.stringify(assertWait)}`,
        );
      }

      if (blockErrors.length > 0) {
        errors.push(...blockErrors);
        shared.push(step);
        continue;
      }

      confirmations.push({
        page,
        heading: spec.heading,
        triggerId: spec.triggerId,
        timeout: 90000,
        servedPath,
        waitPath,
      });
      shared.push({
        kind: "evalScript",
        value: `\${http.get(CONTROL + '${waitPath}')}`,
      });
      i += 4;
    }

    return { confirmations, shared, errors };
  }

  function comparePlatformFlows(androidSteps: Step[], iphoneSteps: Step[]) {
    const { confirmations, shared, errors } =
      splitIosConfirmations(iphoneSteps);
    const androidJudged = judged(androidSteps);
    const iphoneJudged = judged(shared).filter((step) => !asked(step));
    return {
      confirmations,
      errors,
      androidJudged,
      iphoneJudged,
      equal:
        errors.length === 0 &&
        JSON.stringify(androidJudged) === JSON.stringify(iphoneJudged),
    };
  }

  it.each(Object.keys(SCENARIOS))(
    "%s: same screens, markers and time limits, in the same order",
    (name) => {
      const result = comparePlatformFlows(android(name), iphone(name));
      expect(result.errors).toEqual([]);
      expect(result.androidJudged.length).toBeGreaterThan(3);
      expect(result.androidJudged).toEqual(result.iphoneJudged);
    },
  );

  it("verifies all eight iOS browser confirmation sites separately from the shared flow", () => {
    const rawCommands = yaml.loadAll(
      read(`${IPHONE}/return-flow.yaml`),
    )[1] as Command[];
    const toSteps = (list: Command[]): Step[] =>
      list.map((command) => {
        if (typeof command === "string") return { kind: command, value: null };
        const [kind, value] = Object.entries(command)[0]!;
        if (kind === "runFlow" && Array.isArray(value?.commands)) {
          return {
            kind,
            value: {
              ...value,
              commands: toSteps(value.commands),
            },
          };
        }
        return { kind, value };
      });

    const allConfirmations: VerifiedIosConfirmation[] = [];
    const allErrors: string[] = [];
    let guardedContinueTaps = 0;
    const isContinueTap = (step: Step) =>
      step.kind === "tapOn" &&
      (step.value === "Continue" || step.value?.text === "Continue");

    const scan = (steps: Step[], insideContinueGuard: boolean) => {
      const split = splitIosConfirmations(steps);
      allConfirmations.push(...split.confirmations);
      allErrors.push(...split.errors);
      for (const step of steps) {
        if (isContinueTap(step)) {
          expect(insideContinueGuard, JSON.stringify(step)).toBe(true);
          expect(step).toEqual({ kind: "tapOn", value: "Continue" });
          guardedContinueTaps += 1;
        } else if (
          step.kind === "runFlow" &&
          Array.isArray(step.value?.commands)
        ) {
          const isGuard =
            JSON.stringify(step.value.when) ===
              JSON.stringify({ visible: "Continue" }) &&
            JSON.stringify(step.value.commands) ===
              JSON.stringify([{ kind: "tapOn", value: "Continue" }]);
          scan(step.value.commands, isGuard);
        }
      }
    };
    scan(toSteps(rawCommands), false);

    expect(allErrors).toEqual([]);
    expect(guardedContinueTaps).toBe(8);
    expect(allConfirmations).toHaveLength(8);
    const countsByPage = allConfirmations.reduce<Record<string, number>>(
      (acc, entry) => {
        acc[entry.page] = (acc[entry.page] ?? 0) + 1;
        return acc;
      },
      {},
    );
    expect(countsByPage).toEqual({
      login_page: 4,
      three_ds_page: 2,
      google_page: 2,
    });
    for (const entry of allConfirmations) {
      expect(entry.timeout).toBe(90000);
      expect(entry.servedPath).toBe(`/served/${entry.page}`);
      expect(entry.waitPath).toBe(`/wait/${entry.page}`);
    }

    const expectedPerScenario: Record<string, number> = {
      cold_start_signed_out: 0,
      login_return: 1,
      running_links: 0,
      completed_without_card: 1,
      completed: 1,
      cancelled_3ds: 1,
      closed_browser: 1,
      cold_start_signed_in: 1,
      account_switch_pending: 4,
      pending_dismissed: 3,
      google_login_return: 1,
      google_manual_return: 1,
      google_cancelled: 2,
    };
    for (const name of Object.keys(SCENARIOS)) {
      const result = comparePlatformFlows(android(name), iphone(name));
      expect(result.errors, name).toEqual([]);
      expect(result.confirmations, name).toHaveLength(
        expectedPerScenario[name]!,
      );
    }
  });

  it("rejects wrong page, wrong session, missing return, wrong wait target, and bad timeout", () => {
    const mutate = (name: string, edit: (steps: Step[]) => void) => {
      const cloned = structuredClone(iphone(name)) as Step[];
      edit(cloned);
      return comparePlatformFlows(android(name), cloned);
    };
    const indexOf = (steps: Step[], match: (step: Step) => boolean) => {
      const idx = steps.findIndex(match);
      expect(idx).toBeGreaterThan(-1);
      return idx;
    };

    // 1. Wrong page (錯頁)
    const wrongHeading = mutate("completed_without_card", (steps) => {
      const idx = indexOf(
        steps,
        (s) =>
          s.kind === "extendedWaitUntil" &&
          String(s.value?.visible ?? "") === "Continue|模擬 3DS 驗證（非綠界）",
      );
      steps[idx]!.value.visible = "Continue|模擬第三方登入";
    });
    expect(wrongHeading.equal).toBe(false);
    expect(wrongHeading.errors.length).toBeGreaterThan(0);

    const wrongServed = mutate("completed_without_card", (steps) => {
      const idx = indexOf(
        steps,
        (s) =>
          s.kind === "runFlow" &&
          s.value?.when?.visible === "模擬 3DS 驗證（非綠界）",
      );
      steps[idx]!.value.commands[0].value =
        "${output.browserServed = json(http.get(CONTROL + '/served/login_page').body)}";
    });
    expect(wrongServed.equal).toBe(false);
    expect(wrongServed.errors.join("\n")).toContain("/served/three_ds_page");

    // 2. Wrong wait target (錯誤等待目標) — proves evalScript is NOT skipped
    const wrongConfirmWait = mutate("completed_without_card", (steps) => {
      const idx = indexOf(
        steps,
        (s) =>
          s.kind === "evalScript" &&
          String(s.value).includes("/wait/three_ds_page'"),
      );
      steps[idx]!.value =
        "${output.browserPage = json(http.get(CONTROL + '/wait/login_page').body)}";
    });
    expect(wrongConfirmWait.equal).toBe(false);
    expect(wrongConfirmWait.errors.join("\n")).toContain("/wait/three_ds_page");

    const wrongReturnWait = mutate("completed_without_card", (steps) => {
      const idx = indexOf(
        steps,
        (s) =>
          s.kind === "evalScript" &&
          String(s.value).includes("/wait/return_page'"),
      );
      steps[idx]!.value = "${http.get(CONTROL + '/wait/card_form')}";
    });
    expect(wrongReturnWait.equal).toBe(false);
    expect(wrongReturnWait.errors).toEqual([]);
    expect(wrongReturnWait.androidJudged).not.toEqual(
      wrongReturnWait.iphoneJudged,
    );

    // 3. Bad timeout, unconditional Continue tap, and dropped assertions
    const shortConfirmTimeout = mutate("completed_without_card", (steps) => {
      const idx = indexOf(
        steps,
        (s) =>
          s.kind === "extendedWaitUntil" &&
          String(s.value?.visible ?? "").startsWith("Continue|"),
      );
      steps[idx]!.value.timeout = 30000;
    });
    expect(shortConfirmTimeout.equal).toBe(false);
    expect(shortConfirmTimeout.errors.join("\n")).toContain("90000ms");

    const shortActionTimeout = mutate("completed_without_card", (steps) => {
      const idx = indexOf(
        steps,
        (s) =>
          s.kind === "extendedWaitUntil" && s.value?.visible === "完成驗證",
      );
      steps[idx]!.value.timeout = 15000;
    });
    expect(shortActionTimeout.equal).toBe(false);
    expect(shortActionTimeout.androidJudged).not.toEqual(
      shortActionTimeout.iphoneJudged,
    );

    const droppedWaitAssert = mutate("completed_without_card", (steps) => {
      const idx = indexOf(
        steps,
        (s) =>
          s.kind === "assertTrue" && s.value === "${output.browserPage.served}",
      );
      steps.splice(idx, 1);
    });
    expect(droppedWaitAssert.equal).toBe(false);
    expect(droppedWaitAssert.errors.join("\n")).toContain(
      "wait served assertion",
    );

    const droppedServedAssert = mutate("completed_without_card", (steps) => {
      const idx = indexOf(
        steps,
        (s) =>
          s.kind === "runFlow" &&
          s.value?.when?.visible === "模擬 3DS 驗證（非綠界）",
      );
      steps[idx]!.value.commands.pop();
    });
    expect(droppedServedAssert.equal).toBe(false);
    expect(droppedServedAssert.errors.join("\n")).toContain(
      "served verification",
    );

    const unconditionalTap = mutate("completed_without_card", (steps) => {
      const idx = indexOf(
        steps,
        (s) => s.kind === "runFlow" && s.value?.when?.visible === "Continue",
      );
      steps[idx] = { kind: "tapOn", value: "Continue" };
    });
    expect(unconditionalTap.equal).toBe(false);
    expect(unconditionalTap.errors.join("\n")).toContain(
      "conditional Continue tap",
    );

    // 4. Missing return (缺少回跳)
    const missingReturnWait = mutate("completed_without_card", (steps) => {
      const idx = indexOf(
        steps,
        (s) =>
          s.kind === "evalScript" &&
          String(s.value).includes("/wait/return_page'"),
      );
      steps.splice(idx, 1);
    });
    expect(missingReturnWait.equal).toBe(false);

    const missingReturnTap = mutate("completed_without_card", (steps) => {
      const idx = indexOf(
        steps,
        (s) =>
          s.kind === "evalScript" &&
          String(s.value).includes("/mark/return_tap'"),
      );
      steps.splice(idx, 1);
    });
    expect(missingReturnTap.equal).toBe(false);

    const missingGoogleReturnWait = mutate("google_login_return", (steps) => {
      const idx = indexOf(
        steps,
        (s) =>
          s.kind === "evalScript" &&
          String(s.value).includes("/wait/google_return_page'"),
      );
      steps.splice(idx, 1);
    });
    expect(missingGoogleReturnWait.equal).toBe(false);

    // 5. Wrong session / broken isolation (錯會話 / 工作階段一致性)
    const missingSignedOutMark = mutate("account_switch_pending", (steps) => {
      const idx = indexOf(
        steps,
        (s) =>
          s.kind === "evalScript" &&
          String(s.value).includes("/mark/signed_out'"),
      );
      steps.splice(idx, 1);
    });
    expect(missingSignedOutMark.equal).toBe(false);

    const droppedLogoutGuard = mutate("account_switch_pending", (steps) => {
      const idx = indexOf(
        steps,
        (s) =>
          s.kind === "runFlow" &&
          s.value?.when?.visible?.id === "app-nav-account",
      );
      steps.splice(idx, 1, ...(steps[idx]!.value.commands as Step[]));
    });
    expect(droppedLogoutGuard.equal).toBe(false);

    const droppedIsolationAssert = mutate("account_switch_pending", (steps) => {
      const idx = indexOf(
        steps,
        (s) =>
          s.kind === "assertNotVisible" &&
          s.value?.id === "payment-label-sim-card-own",
      );
      steps.splice(idx, 1);
    });
    expect(droppedIsolationAssert.equal).toBe(false);
  });

  it("waits for the iPhone question only where iOS asks it, just before the tap", () => {
    const waits = Object.keys(SCENARIOS).flatMap((name) => {
      const steps = iphone(name);
      return steps.flatMap((step, index) =>
        asked(step) ? [{ name, next: steps[index + 1] }] : [],
      );
    });
    const next = { kind: "tapOn", value: { text: "Open", optional: true } };
    expect(waits).toEqual([
      { name: "cold_start_signed_out", next },
      { name: "cold_start_signed_in", next },
    ]);
  });

  it("answers no iPhone question and makes no step optional", () => {
    const flow = read(`${ANDROID}/return-flow.yaml`);
    expect(flow).not.toMatch(/optional:/);
    for (const name of [...ANDROID_NAMES, HOME_PART, "observe_cold_login_link"])
      for (const { kind, value } of flattenSteps(android(name)))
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
  });

  it("asks the same of the App when Android ended only its process", () => {
    const steps = android("system_ended_payment");
    const forced = android("cold_start_signed_in");
    const named = (list: Step[], name: string) =>
      JSON.parse(JSON.stringify(list).replaceAll(name, "NAME"));
    expect(named(steps, "stopApp")).not.toEqual(named(forced, "stopApp"));
    expect(named(steps, "killApp")).toEqual(named(forced, "stopApp"));
    expect(judged(steps)).toContainEqual({
      kind: "assertVisible",
      value: { id: "payment-pending" },
    });
  });

  it("reads the home screen after the App is opened from the recent apps", () => {
    // The link must have started the App: that is the one Android keeps.
    const first = android("reopened_from_recents").map(({ kind }) => kind);
    expect(first).toContain("stopApp");
    expect(first).not.toContain("killApp");
    const steps = android(HOME_PART);
    expect(steps.map(({ kind }) => kind)).not.toContain("launchApp");
    expect(steps.map(({ kind }) => kind)).not.toContain("openLink");
    const at = (step: Partial<Step>) => {
      const index = steps.findIndex(
        ({ kind, value }) =>
          kind === step.kind &&
          JSON.stringify(value) === JSON.stringify(step.value),
      );
      expect(index, JSON.stringify(step)).toBeGreaterThan(-1);
      return index;
    };
    const notPayment = at({
      kind: "assertNotVisible",
      value: { id: "payment-refresh" },
    });
    const leaves = at({ kind: "tapOn", value: { id: "app-nav-payment" } });
    expect(notPayment).toBeLessThan(leaves);
    expect(steps[leaves - 1]!.value).toContain("/mark/open_payment_screen");
    expect(leaves).toBeLessThan(
      at({ kind: "assertNotVisible", value: { id: "payment-success" } }),
    );
  });

  it("signs out, ends the App during a sign-in and signs in again", () => {
    const steps = flattenSteps(android("system_ended_login"));
    const index = (kind: string, text = "") =>
      steps.findIndex(
        (step) =>
          step.kind === kind && JSON.stringify(step.value).includes(text),
      );
    const ended = index("killApp");
    expect(index("tapOn", "account-logout")).toBeLessThan(ended);
    expect(index("evalScript", "/wait/login_page")).toBeLessThan(ended);
    const after = steps.slice(ended + 1);
    expect(after.slice(0, 2)).toEqual([
      expect.objectContaining({ kind: "evalScript" }),
      { kind: "tapOn", value: "以測試帳號登入" },
    ]);
    expect(after[0]!.value).toContain("/mark/cold_start");
    const text = JSON.stringify(after);
    expect(text.indexOf('"payment-refresh"')).toBeLessThan(
      text.indexOf("/wait/login_page"),
    );
    expect(text.indexOf("/wait/login_page")).toBeLessThan(
      text.indexOf("app-nav-account"),
    );
    expect(after.map(({ kind }) => kind)).not.toContain("launchApp");
  });
});

/**
 * The flows' own conditions, judged on screens written here. Ids and texts are
 * whole patterns and an element counts once all its attributes match, as in
 * Maestro. The screens stand for what the App shows; the App is not run.
 */
describe("a wrong screen fails the two scenarios about an unconfirmed check", () => {
  interface Element {
    id: string;
    text?: string;
    enabled?: boolean;
  }
  const see = (id: string, more: Partial<Element> = {}) => ({ id, ...more });
  const matches = (selector: any, element: Element) =>
    Object.entries(
      typeof selector === "string" ? { text: selector } : selector,
    ).every(([name, wanted]) =>
      name === "enabled"
        ? (element.enabled ?? true) === wanted
        : new RegExp(`^(?:${wanted})$`).test(
            (element as any)[name === "id" ? "id" : "text"] ?? "",
          ),
    );
  /** Every condition of these steps that this screen does not meet. */
  function unmet(steps: Step[], screen: Element[]) {
    const shown = (selector: any) =>
      screen.some((element) => matches(selector, element));
    return steps.filter(({ kind, value }) => {
      const wanted =
        kind === "extendedWaitUntil"
          ? value
          : kind === "assertVisible"
            ? { visible: value }
            : kind === "assertNotVisible"
              ? { notVisible: value }
              : {};
      return (
        (wanted.visible !== undefined && !shown(wanted.visible)) ||
        (wanted.notVisible !== undefined && shown(wanted.notVisible))
      );
    });
  }
  const at = (steps: Step[], kind: string, text = "") => {
    const index = steps.findIndex(
      (step) => step.kind === kind && JSON.stringify(step.value).includes(text),
    );
    expect(index, `${kind} ${text}`).toBeGreaterThan(-1);
    return index;
  };
  /** The steps after a marker, up to the next tap, start or end of the App. */
  function after(file: string, scenario: string, marker: string, taps = 1) {
    const steps = stepsOf(file, scenario);
    let rest = steps.slice(at(steps, "evalScript", `/mark/${marker}'`) + 1);
    for (let tap = 0; tap < taps; tap += 1)
      rest = rest.slice(at(rest, "tapOn") + 1);
    const end = rest.findIndex(({ kind }) =>
      ["tapOn", "stopApp", "launchApp"].includes(kind),
    );
    return end === -1 ? rest : rest.slice(0, end);
  }

  const SUCCESS = see("payment-success", {
    text: "付款方式已依伺服器結果更新。",
  });
  const PENDING = see("payment-pending", {
    text: "付款結果待確認，請勿重複送出。",
  });
  const CARD_OF_A = see("payment-label-sim-card-own");
  const CARD_OF_B = see("payment-label-sim-card-b-own");
  const base = [see("app-nav-account"), see("native-passenger-application")];
  const paymentScreen = (card: Element) => [
    ...base,
    see("payment-refresh"),
    card,
    see("payment-add"),
  ];
  const flows = [`${IPHONE}/return-flow.yaml`, `${ANDROID}/return-flow.yaml`];
  const name = "account_switch_pending";
  // On the iPhone the question "Open" is tapped after each link.
  const link = (file: string) => (file.startsWith(ANDROID) ? 0 : 1);

  describe.each(flows)("%s", (file) => {
    it.each([
      ["b_payment_screen", CARD_OF_B, CARD_OF_A, 1],
      // The link, then "ask again".
      ["old_link_opened", CARD_OF_B, CARD_OF_A, 1 + link(file)],
      ["b_payment_screen_again", CARD_OF_B, CARD_OF_A, 1],
      ["a_payment_screen", CARD_OF_A, CARD_OF_B, 1],
    ])(
      "%s: only the passenger's own card, nothing unconfirmed and no success",
      (marker, own, other, taps) => {
        const steps = after(file, name, marker, taps);
        const right = paymentScreen(own);
        expect(unmet(steps, right)).toEqual([]);
        for (const wrong of [other, PENDING, SUCCESS])
          expect(
            unmet(steps, [...right, wrong]).map(({ value }) => value),
          ).toEqual([{ id: wrong.id }]);
        expect(unmet(steps, paymentScreen(other))).toHaveLength(2);
        const blocked = right.map((element) =>
          element.id === "payment-add"
            ? { ...element, enabled: false }
            : element,
        );
        expect(unmet(steps, blocked).map(({ value }) => value)).toEqual([
          { id: "payment-add", enabled: true },
        ]);
      },
    );

    it("A's old link starts the App as B on either screen, without A's result", () => {
      const steps = after(file, name, "cold_start", link(file));
      const home = [...base, see("home-title", { text: "預約叫車" })];
      for (const right of [home, paymentScreen(CARD_OF_B)]) {
        expect(unmet(steps, right)).toEqual([]);
        for (const wrong of [CARD_OF_A, PENDING, SUCCESS])
          expect(
            unmet(steps, [...right, wrong]).map(({ value }) => value),
          ).toEqual([{ id: wrong.id }]);
      }
      expect(
        unmet(steps, [see("unmatched", { text: "Unmatched Route" })]).length,
      ).toBeGreaterThan(1);
    });

    it("opens the link that brought A back, twice, and never binds as B", () => {
      const steps = flattenSteps(stepsOf(file, name));
      const links = steps.filter(({ kind }) => kind === "openLink");
      expect(links.map(({ value }) => value)).toEqual(
        Array(2).fill(
          "drtspassenger://payment-methods/return?ecpay_3ds=failed",
        ),
      );
      const asB = steps.slice(at(steps, "tapOn", "以第二位乘客登入"));
      const taps = (list: Step[]) =>
        list
          .filter(({ kind }) => kind === "tapOn")
          .map(({ value }) => value.id ?? value.text ?? value);
      expect(taps(steps).filter((tap) => tap === "payment-bind")).toHaveLength(
        1,
      );
      const answer = steps[at(steps, "tapOn", "取消驗證")]!.value;
      expect(runInNewContext(answer.slice(2, -1), { SCENARIO: name })).toBe(
        "取消驗證",
      );
      expect(taps(asB)).not.toContain("payment-bind");
      expect(taps(asB)).toContain("payment-add");
      // A, B and A again leave and enter through the App's own screens.
      expect(
        taps(steps).filter((tap) =>
          ["account-logout", "以測試帳號登入", "以第二位乘客登入"].includes(
            tap,
          ),
        ),
      ).toEqual([
        "account-logout",
        "以測試帳號登入",
        "account-logout",
        "以第二位乘客登入",
        "account-logout",
        "以測試帳號登入",
      ]);
    });

    it("pending_dismissed: nothing can be added or removed until it is closed", () => {
      const dismissed = "pending_dismissed";
      const REMOVE = see("payment-remove-sim-card-own");
      const screen = (enabled: boolean, ...more: Element[]) => [
        ...paymentScreen(CARD_OF_A).filter(({ id }) => id !== "payment-add"),
        { ...REMOVE, enabled },
        see("payment-add", { enabled }),
        ...more,
      ];
      const DISMISS = see("payment-dismiss-pending");
      const before = after(file, dismissed, "cold_start_seen", 2);
      expect(unmet(before, screen(false, PENDING, DISMISS))).toEqual([]);
      expect(unmet(before, screen(true, PENDING, DISMISS))).toHaveLength(2);
      expect(unmet(before, screen(false, DISMISS))).toHaveLength(1);
      expect(unmet(before, screen(false, PENDING))).toHaveLength(1);
      expect(
        unmet(before, screen(false, PENDING, DISMISS, SUCCESS)),
      ).toHaveLength(1);

      const closed = after(file, dismissed, "dismiss_pending");
      expect(unmet(closed, screen(true))).toEqual([]);
      expect(unmet(closed, screen(false))).toHaveLength(2);
      expect(unmet(closed, screen(true, PENDING))).toHaveLength(1);
      expect(unmet(closed, screen(true, SUCCESS))).toHaveLength(1);

      const steps = stepsOf(file, dismissed);
      const bound = steps.slice(at(steps, "evalScript", "dismiss_pending"));
      const back = bound
        .slice(at(bound, "tapOn", "返回 App 付款方式") + 1)
        .filter(({ kind }) => kind !== "takeScreenshot");
      const NEW_CARD = see("payment-label-sim-card-pending_dismissed");
      expect(unmet(back, screen(true, SUCCESS, NEW_CARD))).toEqual([]);
      expect(unmet(back, screen(true, SUCCESS))).toHaveLength(1);
      expect(unmet(back, screen(true, NEW_CARD))).toHaveLength(1);
      expect(
        unmet(back, screen(true, SUCCESS, NEW_CARD, PENDING)),
      ).toHaveLength(1);
    });
  });
});

describe("one scenario in the emulator", () => {
  /** Maestro and the emulator's answers; the script's own steps are real. */
  function scenario(name: string, env: Record<string, string> = {}) {
    const app = "com.cctechsupport.drts.passenger";
    const own = `[0,42,10190,${app},x]`;
    const place = `[0,137,12,${app}/.MainActivity]`;
    mkdirSync(path.join(work, "evidence/screens"), { recursive: true });
    mkdirSync(path.join(work, "maestro/bin"), { recursive: true });
    stub(
      "maestro",
      `for word; do case "$word" in SCENARIO=*) step="\${word#*=}" ;; esac; done
echo "flow $step" >> "${work}/calls"
[[ "$step" != "\${FAILS:-}" ]]`,
    );
    symlinkSync(
      path.join(work, "bin/maestro"),
      path.join(work, "maestro/bin/maestro"),
    );
    stub("curl", `echo "control \${*: -1}" >> "${work}/calls"`);
    stub("sleep", "");
    stub(
      "adb",
      `case "$*" in
  "logcat -b events -d")
    echo "I am_proc_start: ${own}"; echo "I am_kill : ${own}"
    echo "I am_proc_start: ${own}"
    if [[ -n "\${NEW_PLACE:-}" ]]; then echo "I wm_create_activity: ${place}"; fi
    echo "I wm_restart_activity: ${place}" ;;
  "shell am kill "*) touch "${work}/ended"; echo "$*" >> "${work}/calls" ;;
  "shell pidof "*)
    # Still there once more after it was told to end; back after the tap.
    if [[ -e "${work}/tapped" ]]; then echo 43
    elif [[ -e "${work}/ended" ]]; then exit 1
    else echo 42; fi ;;
  "shell wm size") echo "Physical size: 1080x2400" ;;
  "shell input tap "*)
    echo "$*" >> "${work}/calls"
    if [[ -z "\${NOTHING_OPENS:-}" ]]; then touch "${work}/tapped"; fi ;;
  "shell input "*) echo "$*" >> "${work}/calls" ;;
esac`,
    );
    const { text } = run(`run_scenario ${name}`, env);
    const calls = readFileSync(path.join(work, "calls"), "utf8")
      .trim()
      .split("\n")
      .map((call) => call.replace(/http:\S+?\/(?=scenario|mark)/, ""));
    const results = readFileSync(
      path.join(work, "evidence/screen-results.tsv"),
      "utf8",
    );
    for (const file of ["calls", "ended", "tapped"])
      rmSync(path.join(work, file), { force: true });
    rmSync(path.join(work, "maestro"), { recursive: true });
    return { text, calls, result: results.trim().split("\n").at(-1) };
  }

  it("ends the App behind another one and opens it from the recent apps", () => {
    const name = "reopened_from_recents";
    const { calls, result } = scenario(name);
    expect(result).toBe(`${name}\tpassed`);
    expect(calls).toEqual([
      `control scenario/${name}`,
      `flow ${name}`,
      "shell input keyevent KEYCODE_HOME",
      "shell am kill com.cctechsupport.drts.passenger",
      "shell input keyevent KEYCODE_APP_SWITCH",
      "control mark/reopened",
      "shell input tap 540 1200",
      `flow ${HOME_PART}`,
    ]);
  });

  it("fails when either part fails or the App does not open", () => {
    const name = "reopened_from_recents";
    const first = scenario(name, { FAILS: name });
    expect(first.result).toBe(`${name}\tfailed`);
    expect(first.calls).not.toContain(`flow ${HOME_PART}`);
    expect(scenario(name, { FAILS: HOME_PART }).result).toBe(`${name}\tfailed`);
    const closed = scenario(name, { NOTHING_OPENS: "1" });
    expect(closed.result).toBe(`${name}\tfailed`);
    expect(closed.calls).not.toContain(`flow ${HOME_PART}`);
  });

  it("does not take a forced stop for what Android does by itself", () => {
    for (const name of Object.keys(ANDROID_SCENARIOS)) {
      const { result, text } = scenario(name, { NEW_PLACE: "1" });
      expect(result).toBe(`${name}\tfailed`);
      expect(text).toContain("does not show that it kept the App's place");
      expect(scenario(name).result).toBe(`${name}\tpassed`);
    }
    expect(scenario("cold_start_signed_in", { NEW_PLACE: "1" }).result).toBe(
      "cold_start_signed_in\tpassed",
    );
  });
});

describe("the workflow and the script", () => {
  it("runs Android's own scenarios as conditions, not as observations", () => {
    expect(script).toContain('$(node "$SERVICE" scenarios android)');
    const flow = read(`${ANDROID}/return-flow.yaml`);
    expect([...flow.matchAll(/'(observe_\w+)'/g)].map((m) => m[1])).toEqual([
      "observe_cold_login_link",
    ]);
    expect(flow + script).not.toMatch(/system_ended_app/);
  });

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
