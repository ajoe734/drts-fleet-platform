/**
 * The parts of the driver activation check that can be judged without an emulator.
 *
 * REAL: the local service (its HTTP side, its log, the judge, the receipt, what it
 * publishes), run-emulator.sh's own functions and scenario steps, and the API's
 * own mail sender. SIMULATED: the phone and the App on it, the driver API and
 * PostgreSQL. The hosted workflow runs the App, the API and the database.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http, { type RequestListener } from "node:http";
import { createRequire } from "node:module";
import net, { type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { createDriverOnboardingTransport } from "../../../apps/api/src/modules/driver-onboarding/driver-onboarding-transport";

interface Event {
  seq: number;
  scenario: string;
  caller: string;
  path: string;
  method?: string;
  status?: number | null;
  host?: string;
  note?: any;
}
interface Phone {
  processId(): Promise<string | null>;
  front(): Promise<string | null>;
  become(state: string): Promise<void>;
  start(): Promise<void>;
  home(): Promise<void>;
  open(link: string): Promise<void>;
  closeBrowser(): Promise<unknown>;
  type(text: string): Promise<unknown>;
  texts(): Promise<string>;
  picture(): Promise<Buffer>;
}
interface LocalService {
  events: Event[];
  deliver(channel: string, recipient: string, text: string): void;
  handlePublic: RequestListener;
  handleControl: RequestListener;
  audience(): string;
  secrets(): string[];
}
interface LocalServiceModule {
  APP: string;
  BROWSER: string;
  HOST: string;
  REFUSED_HOSTS: string[];
  REGISTER_PATH: string;
  SCENARIOS: Record<string, { acceptance: string; roles: string[] }>;
  checkScenario(
    name: string,
    events: Event[],
  ): { passed: boolean; problems: string[]; sequence: object[] };
  buildReceipt(input: {
    build: object;
    prepared: object;
    screens: Record<string, string>;
    events: Event[];
  }): any;
  createLocalService(options: {
    apiPort: number;
    database: object;
    worker: (action: string, payload?: any) => Promise<any>;
    phone: Phone;
    keepSecret?: (value: string) => void;
    keepPicture?: (name: string, picture: Buffer) => void;
    waitMs?: number;
    mostDrivers?: number;
  }): LocalService;
  createPhone(options: {
    adb: (args: string[]) => Promise<string | Buffer>;
    apk?: string;
    pause?: number;
  }): Phone;
  receiveMail(
    socket: net.Socket,
    deliver: (recipient: string, text: string) => void,
  ): void;
  receiveSms(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    deliver: (recipient: string, text: string) => void,
  ): void;
  readMessage(text: string): { token: string; code: string } | null;
  scrub(text: string, secrets: string[]): string;
  holdsSecret(text: string, secrets: string[]): boolean;
  waysToWrite(driver: {
    mobile: string;
    email: string;
    code: string;
    token: string;
  }): string[];
  publish(from: string, to: string, secrets: string[]): string[];
}

// Not a dependency of the workspace itself; eslint brings it.
const load = createRequire(import.meta.url);
const yaml = createRequire(load.resolve("eslint/package.json"))("js-yaml");

const ROOT = path.resolve(__dirname, "../../..");
const CHECK = "tests/e2e/driver-native-android-activation";
const WORKFLOW = ".github/workflows/driver-android-activation-emulator.yml";
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const service = (await import(
  "../../e2e/driver-native-android-activation/local-service.mjs" as string
)) as LocalServiceModule;
const { APP, BROWSER, HOST, REFUSED_HOSTS, REGISTER_PATH, SCENARIOS } = service;
const { checkScenario, buildReceipt } = service;
const NAMES = Object.keys(SCENARIOS);

let work: string;
beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), "driver-activation-"));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function stub(name: string, body: string) {
  const bin = path.join(work, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path.join(bin, name), 0o755);
}
/** Loads the script as the workflow does and calls its own functions. */
function run(commands: string, directory = work) {
  const result = spawnSync(
    "bash",
    ["-c", `source ${CHECK}/run-emulator.sh\n${commands}`],
    {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        PATH: `${path.join(directory, "bin")}:${process.env.PATH}`,
        HOME: directory,
        DRIVER_ACTIVATION_ALLOW_LOCAL: "1",
        DRIVER_ACTIVATION_WORK_DIR: directory,
      },
    },
  );
  return { status: result.status, text: result.stdout + result.stderr };
}
async function listen(server: Server) {
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  return (server.address() as AddressInfo).port;
}

/* ------------------------------------------------- a run without an emulator */

const LAUNCHER = "com.google.android.apps.nexuslauncher";
/** What run-emulator.sh does in each scenario, read from the script itself. */
function stepsOfTheScript(directory: string) {
  const { status, text } = run(
    `tell() { echo "tell $1"; }
     see() { echo "see $1 \${2:-first}"; }
     picture() { echo "tell picture/$1"; }
     sleep() { :; }
     for name in ${NAMES.join(" ")}; do echo "scenario $name"; "scenario_$name"; done`,
    directory,
  );
  expect(status, text).toBe(0);
  const steps: Record<string, string[][]> = {};
  let name = "";
  for (const line of text.trim().split("\n")) {
    const [what, ...rest] = line.split(" ") as [string, ...string[]];
    if (what === "scenario") steps[(name = rest[0]!)] = [];
    else steps[name]!.push([what, ...rest]);
  }
  return steps;
}

/** The driver API and its tables, as far as the App and the judge need them. */
function createBackend() {
  const invitations: any[] = [];
  const bindings: any[] = [];
  const families: any[] = [];
  const drafts: any[] = [];
  const suspended = new Set<string>();
  const refuse = (code: string) => ({ status: 403, body: { error: { code } } });
  const data = (body: object, status = 200) => ({
    status,
    body: { data: body },
  });

  function register(body: any) {
    const byLink = Boolean(body.activationToken);
    const invitation = invitations.find((one) =>
      byLink
        ? one.token === body.activationToken
        : one.mobile === body.registrationContact,
    );
    if (invitation?.status !== "pending" || invitation.expired)
      return refuse("DRIVER_REGISTRATION_INVALID");
    if (!byLink) {
      if (invitation.wrongCodes >= 5)
        return refuse("DRIVER_REGISTRATION_INVALID");
      if (invitation.code !== body.registrationCode) {
        invitation.wrongCodes += 1;
        return refuse("DRIVER_REGISTRATION_INVALID");
      }
    }
    if (suspended.has(invitation.driverId))
      return refuse("DRIVER_AUTH_SUSPENDED");
    invitation.status = "used";
    const session = {
      access_token: `access-${randomUUID()}`,
      refresh_token: `drvrefresh_${randomBytes(24).toString("base64url")}`,
      driver_id: invitation.driverId,
      binding_id: `binding_${randomUUID()}`,
    };
    bindings.push({ ...session, device_id: body.deviceId, status: "active" });
    families.push({
      driver_id: session.driver_id,
      binding_id: session.binding_id,
      current_token_hash: createHash("sha256")
        .update(session.refresh_token)
        .digest("hex"),
      rotation_counter: 0,
      status: "active",
    });
    return data(session, 201);
  }
  function answer(route: string, body: any, bearer: string) {
    if (route === REGISTER_PATH) return register(body);
    if (route === "/driver-activate")
      return { status: 200, body: "<h1>…</h1>" };
    if (route === "/api/driver/profile") {
      const owner = bindings.find((one) => one.access_token === bearer);
      return owner
        ? data({ driver_id: owner.driver_id, name: "" })
        : { status: 401, body: {} };
    }
    const [, id, action] =
      /^\/api\/(?:admin\/supply-review\/submissions|regulatory-registry\/drivers)\/([^/]+)\/(\w+)$/.exec(
        route,
      ) ?? [];
    if (action === "start") return data({ revision_no: 2 });
    if (action === "approve") return data({ canonical_driver_id: `drv_${id}` });
    if (action !== "lifecycle") return { status: 404, body: {} };
    suspended.add(id!);
    return data({ lifecycle_status: "suspended" });
  }
  const api = http.createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      const { status, body } = answer(
        request.url!,
        text ? JSON.parse(text) : {},
        (request.headers.authorization ?? "").replace("Bearer ", ""),
      );
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  });
  const database = {
    async query(sql: string, [driverId]: string[]) {
      const own = (rows: any[]) =>
        rows.filter((row) => (row.driver_id ?? row.driverId) === driverId);
      if (sql.startsWith("UPDATE")) {
        const [invitation] = own(invitations);
        invitation.expired = true;
        return { rowCount: 1 };
      }
      if (sql.includes("driver_device_bindings"))
        return { rows: own(bindings) };
      if (sql.includes("driver_refresh_families"))
        return { rows: own(families) };
      return {
        rows: own(invitations).map((one) => ({
          status: one.status,
          expired: one.expired,
          wrong_codes: one.wrongCodes,
        })),
      };
    },
  };
  return { api, database, invitations, drafts };
}

/** A phone with the App on it. `open` and `see` do what the App does. */
function createSimulatedPhone(ask: (request: AppRequest) => Promise<any>) {
  const phone = {
    installed: true,
    process: 0,
    front: LAUNCHER,
    device: "",
    session: null as any,
    shows: "signed_out",
    typed: [] as string[],
    texts: "",
    pictures: 0,
  };
  const forget = () => {
    Object.assign(phone, { process: 0, front: LAUNCHER, session: null });
    Object.assign(phone, { device: randomUUID(), shows: "signed_out" });
    phone.typed = [];
  };
  let processes = 100;
  const register = async (proof: object) => {
    const answer = await ask({
      method: "POST",
      path: REGISTER_PATH,
      body: { ...proof, deviceId: phone.device },
    });
    if (answer.data) phone.session = answer.data;
    phone.shows =
      {
        DRIVER_REGISTRATION_INVALID: "refused",
        DRIVER_AUTH_SUSPENDED: "suspended",
      }[answer.error?.code as string] ?? "workspace";
  };
  const start = () => {
    phone.process ||= processes += 1;
    phone.front = APP;
  };
  const adapter: Phone = {
    processId: async () => (phone.process ? String(phone.process) : null),
    front: async () => phone.front,
    async become(state) {
      forget();
      phone.installed = state !== "removed";
    },
    start: async () => start(),
    async home() {
      phone.front = LAUNCHER;
    },
    async open(link) {
      if (!phone.installed) {
        phone.front = BROWSER;
        await ask({ method: "GET", path: "/driver-activate", browser: true });
        return;
      }
      start();
      if (phone.session) phone.shows = "already_signed_in";
      else await register({ activationToken: link.split("#token=")[1] });
    },
    closeBrowser: async () => undefined,
    async type(text) {
      phone.typed.push(text);
    },
    texts: async () => `<hierarchy>${phone.texts}</hierarchy>`,
    async picture() {
      phone.pictures += 1;
      return Buffer.from("picture");
    },
  };
  return { phone, adapter, register };
}
interface AppRequest {
  method: string;
  path: string;
  body?: object;
  token?: string;
  browser?: boolean;
  host?: string;
}

async function createRun(options: { waitMs?: number } = {}) {
  const backend = createBackend();
  const apiPort = await listen(backend.api);
  const pictures: string[] = [];
  let publicPort = 0;
  const ask = (request: AppRequest) =>
    new Promise<any>((resolve, reject) => {
      const sent = http.request(
        {
          host: "127.0.0.1",
          port: publicPort,
          method: request.method,
          path: request.path,
          headers: {
            Host: request.host ?? HOST,
            "User-Agent": request.browser
              ? "Mozilla/5.0 (Linux; Android 13) Chrome/113.0.0.0 Mobile"
              : "okhttp/4.12.0",
            ...(request.token
              ? { Authorization: `Bearer ${request.token}` }
              : {}),
          },
        },
        (response) => {
          let text = "";
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => {
            try {
              resolve(JSON.parse(text));
            } catch {
              resolve({ status: response.statusCode, text });
            }
          });
        },
      );
      sent.on("error", reject);
      sent.end(request.body ? JSON.stringify(request.body) : undefined);
    });
  const { phone, adapter, register } = createSimulatedPhone(ask);

  const codes = ["700001", "700002", "700003", "700004", "700005", "700006"];
  async function worker(action: string, payload: any) {
    if (action === "submit") {
      backend.drafts.push(payload.driverDrafts[0]);
      return null;
    }
    const draft = backend.drafts.pop();
    const token = randomBytes(32).toString("base64url");
    const number = backend.invitations.length;
    // The twelfth driver's code is the first that starts with 0.
    const code =
      number === 11 ? "012345" : (codes[number] ?? `71000${number % 10}`);
    backend.invitations.push({
      driverId: `drv_${draft.submissionId}`,
      mobile: draft.mobile,
      token,
      code,
      status: "pending",
      expired: false,
      wrongCodes: 0,
    });
    const link = `https://${HOST}/driver-activate#token=${token}`;
    local.deliver(
      "sms",
      draft.mobile,
      `啟用 App ${link}\n六位數註冊碼 ${code}，`,
    );
    local.deliver("email", draft.email, `${link}\n\n驗證碼 ${code}，`);
    return { counts: { accepted: 2 } };
  }
  const local = service.createLocalService({
    apiPort,
    database: backend.database,
    worker,
    phone: adapter,
    keepPicture: (name) => pictures.push(name),
    ...options,
  });
  const servers = [
    backend.api,
    http.createServer(local.handlePublic),
    http.createServer(local.handleControl),
  ];
  publicPort = await listen(servers[1]!);
  const controlPort = await listen(servers[2]!);
  const control = async (action: string) => {
    const response = await fetch(`http://127.0.0.1:${controlPort}/${action}`);
    return { status: response.status, body: (await response.json()) as any };
  };
  const tell = async (action: string) => {
    const { status, body } = await control(action);
    expect(status, `${action}: ${JSON.stringify(body)}`).toBe(200);
    return body;
  };

  /** One STEP of activation-flow.yaml. */
  async function see(step: string, role: string) {
    if (step === "workspace") {
      phone.shows = "workspace";
      await ask({
        method: "GET",
        path: "/api/driver/profile",
        token: phone.session?.access_token,
      });
      await tell(`mark/workspace_${role}`);
    } else if (step === "browser_page") await tell("mark/browser_page");
    else if (step === "manual_code" || step === "wrong_codes") {
      await tell("type/contact");
      const [contact] = phone.typed;
      const tries = step === "manual_code" ? 1 : 6;
      for (let count = 1; count <= tries; count += 1) {
        await tell(count < tries ? "type/wrong-code" : "type/code");
        await register({
          registrationContact: contact,
          registrationCode: phone.typed.at(-1),
        });
        expect(await tell(`wait/${count}`)).toEqual({ answered: count });
        if (step === "wrong_codes") await tell("mark/refused");
      }
    } else {
      expect(phone.shows).toBe(step);
      await tell(`mark/${step}`);
    }
  }
  async function play(steps: Record<string, string[][]>) {
    const prepared = await tell("prepare");
    for (const [name, list] of Object.entries(steps)) {
      await tell(`scenario/${name}`);
      for (const [what, first, second] of list)
        if (what === "tell") await tell(first!);
        else await see(first!, second!);
    }
    return prepared;
  }
  const close = () => servers.forEach((server) => server.close());
  return { local, phone, pictures, ask, control, tell, play, close };
}

let whole: Awaited<ReturnType<typeof createRun>>;
let prepared: object;
let steps: Record<string, string[][]>;
beforeAll(async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "driver-activation-"));
  steps = stepsOfTheScript(directory);
  rmSync(directory, { recursive: true, force: true });
  whole = await createRun();
  prepared = await whole.play(steps);
}, 60_000);
afterAll(() => whole?.close());

const events = () => structuredClone(whole.local.events);
const allPassed = () =>
  Object.fromEntries(NAMES.map((name) => [name, "passed"]));
const receiptOf = (change: Partial<Parameters<typeof buildReceipt>[0]> = {}) =>
  buildReceipt({
    build: { commit: "a".repeat(40) },
    prepared,
    screens: allPassed(),
    events: events(),
    ...change,
  });

describe("a complete run", () => {
  it("passes every scenario with the steps run-emulator.sh really takes", () => {
    for (const name of NAMES)
      expect(checkScenario(name, events()), name).toMatchObject({
        passed: true,
        problems: [],
      });
    expect(receiptOf()).toMatchObject({ passed: true });
  });

  it("covers each scenario of the task once", () => {
    expect(NAMES).toEqual([
      "cold_start",
      "background",
      "replayed_link",
      "signed_in",
      "manual_code",
      "wrong_codes",
      "browser",
      "expired",
      "suspended",
    ]);
    expect(Object.keys(steps)).toEqual(NAMES);
  });

  it("enrols drivers until a code starts with 0, and gives each its own link", () => {
    // 10 for the scenarios before it, 1 unused, and the one with the 0.
    expect(prepared).toEqual({
      driversApproved: 12,
      smsReceived: 12,
      emailsReceived: 12,
    });
  });

  it("always lists what an emulator cannot show, and registers nothing", () => {
    for (const receipt of [
      receiptOf(),
      receiptOf({ screens: {}, events: [] }),
    ]) {
      expect(receipt.notVerified).toEqual({
        physicalPhone: "unverified",
        storeSigning: "unverified",
        automaticDomainVerification: "unverified",
        realSmsReceived: "unverified",
        realEmailReceived: "unverified",
        ios: "unverified",
      });
      expect(receipt.acceptanceKeysRegistered).toEqual([]);
      expect(receipt.limits.join(" ")).toMatch(/approved for the App by hand/);
      expect(receipt.limits.join(" ")).toMatch(/Nobody waited 24 hours/);
    }
  });

  it("writes no link, code, contact or session token into its log or receipt", () => {
    const secrets = whole.local.secrets();
    // 12 drivers with link, code and contacts, and 8 sessions.
    expect(secrets.length).toBeGreaterThan(12 * 9);
    const text = JSON.stringify([events(), receiptOf()]);
    expect(service.holdsSecret(text, secrets)).toBe(false);
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/09\d{8}|@|drvrefresh_|access-/);
  });
});

describe("a scenario that was not run", () => {
  it.each(NAMES)("%s: no result on the screen fails the receipt", (name) => {
    const screens = allPassed();
    delete screens[name];
    const receipt = receiptOf({ screens });
    expect(receipt.passed).toBe(false);
    expect(
      receipt.scenarios.find((one: any) => one.scenario === name),
    ).toMatchObject({ passed: false, screen: "not_run", records: "passed" });
  });

  it.each(NAMES)("%s: no record of it fails the receipt", (name) => {
    const receipt = receiptOf({
      events: events().filter((event) => event.scenario !== name),
    });
    expect(receipt.passed).toBe(false);
    expect(
      receipt.scenarios.find((one: any) => one.scenario === name),
    ).toMatchObject({
      passed: false,
      screen: "passed",
      records: "failed",
      problems: ["missing: database start"],
    });
  });

  it("a failed step on the screen fails the receipt", () => {
    const screens = { ...allPassed(), background: "failed" };
    expect(receiptOf({ screens }).passed).toBe(false);
  });

  it.each(NAMES)("%s: any judged step left out fails it", (name) => {
    const own = events().filter((event) => event.scenario === name);
    const { sequence } = checkScenario(name, own) as {
      sequence: { seq: number; step: string }[];
    };
    for (const { seq, step } of sequence) {
      const without = own.filter((event) => event.seq !== seq);
      expect(
        checkScenario(name, without).passed,
        `${name} without ${step}`,
      ).toBe(false);
    }
  });
});

describe("a screen that says one thing while the records say another", () => {
  const registration = (list: Event[], index = 0) =>
    list.filter((event) => event.path === REGISTER_PATH)[index]!;
  const stored = (list: Event[], moment: string, role = "first") => {
    const event = list.find(
      (one) => one.caller === "database" && one.path === moment,
    )!;
    return event.note.drivers[`${event.scenario}/${role}`];
  };
  const script = (list: Event[], name: string, index = 0) =>
    list.filter((event) => event.caller === "script" && event.path === name)[
      index
    ]!;

  const cases: [string, string, (list: Event[]) => unknown, string][] = [
    [
      "cold_start",
      "the workspace is shown, but the database has no binding",
      (list) =>
        Object.assign(stored(list, "end"), { bindings: [], sessions: [] }),
      "database end: number of bindings of first is 0, expected 1",
    ],
    [
      "cold_start",
      "the database has two bindings",
      (list) =>
        stored(list, "end").bindings.push(stored(list, "end").bindings[0]),
      "database end: number of bindings of first is 2, expected 1",
    ],
    [
      "cold_start",
      "the binding belongs to another device than the App's",
      (list) => (stored(list, "end").bindings[0].device = "device-99"),
      "database end: bound device of first is device-99",
    ],
    [
      "cold_start",
      "the invitation is still open",
      (list) => (stored(list, "end").invitation = "pending"),
      "database end: invitation of first is pending, expected used",
    ],
    [
      "cold_start",
      "the API answered with another driver's profile",
      (list) =>
        (list.find(
          (one) => one.path === "/api/driver/profile",
        )!.note.profileOf = "background/first"),
      "the API did not give the App the profile of first",
    ],
    [
      "cold_start",
      "the link signed another driver in",
      (list) => (registration(list).note.signedInAs = "background/first"),
      "registration of first: signed-in driver is background/first",
    ],
    [
      "cold_start",
      "the App was running already",
      (list) => (script(list, "opening").note.running = true),
      "the App was already running when the link of first was opened",
    ],
    [
      "cold_start",
      "the link opened in the browser",
      (list) => (script(list, "opened").note.front = BROWSER),
      `Android opened the link of first in ${BROWSER}, expected ${APP}`,
    ],
    [
      "background",
      "the App had ended in the background",
      (list) => {
        script(list, "background").note.running = false;
        script(list, "opening").note.running = false;
      },
      "the App was not running in the background",
    ],
    [
      "background",
      "Android started the App again for the link",
      (list) => (script(list, "opened").note.sameProcess = false),
      "the App had been ended and started again",
    ],
    [
      "replayed_link",
      "the second opening came from the same device",
      (list) =>
        (registration(list, 1).note.device = registration(list).note.device),
      "registration of first: it came from a known device",
    ],
    [
      "replayed_link",
      "the refusal is shown, but the API registered the device",
      (list) =>
        Object.assign(registration(list, 1), {
          status: 201,
          note: { ...registration(list).note, device: "device-98" },
        }),
      "registration of first: result is registered, expected DRIVER_REGISTRATION_INVALID",
    ],
    [
      "replayed_link",
      "the refusal is shown, but there is a second binding",
      (list) =>
        stored(list, "end").bindings.push({
          session: "session-98",
          device: "device-98",
          status: "active",
        }),
      "database end: number of bindings of first is 2, expected 1",
    ],
    [
      "replayed_link",
      "the first binding was replaced",
      (list) => (stored(list, "end").bindings[0].session = "session-98"),
      "database end: first changed",
    ],
    [
      "signed_in",
      "the App sent the other driver's link after all",
      (list) => {
        const shown = list.findIndex((one) => one.path === "already_signed_in");
        list.splice(shown, 0, {
          ...registration(list, 1),
          seq: list[shown]!.seq,
        });
      },
      "a registration nobody asked for before: screen already_signed_in",
    ],
    [
      "signed_in",
      "the first driver's session was renewed",
      (list) => (stored(list, "kept").sessions[0].renewed = 1),
      "database kept: first changed",
    ],
    [
      "signed_in",
      "the first driver's session was closed",
      (list) => (stored(list, "kept").sessions[0].status = "revoked"),
      "database kept: session of first is revoked, expected active",
    ],
    [
      "signed_in",
      "the other invitation was used up",
      (list) => (stored(list, "kept", "second").invitation = "used"),
      "database kept: invitation of second is used, expected pending",
    ],
    [
      "signed_in",
      "the workspace was loaded with another session",
      (list) =>
        (list
          .filter(
            (one) =>
              one.path === "/api/driver/profile" &&
              one.note.driver === "signed_in/first",
          )
          .at(-1)!.note.session = "session-98"),
      "the App used another session than the one of first",
    ],
    [
      "manual_code",
      "the code did not start with 0",
      (list) => (registration(list).note.startsWithZero = false),
      "registration of first: first digit 0 is false, expected true",
    ],
    [
      "manual_code",
      "the device was registered by the link instead of the code",
      (list) => (registration(list).note.proof = "link"),
      "registration of first: proof is link, expected code",
    ],
    [
      "manual_code",
      "the link still worked after the code",
      (list) => Object.assign(registration(list, 1), { status: 201 }),
      "registration of first: success is true, expected false",
    ],
    [
      "wrong_codes",
      "only four wrong codes were sent",
      (list) => list.splice(list.indexOf(registration(list, 4)), 1),
      "registration of first: code is right, expected wrong",
    ],
    [
      "wrong_codes",
      "the right code was accepted after five wrong ones",
      (list) =>
        Object.assign(registration(list, 5), {
          status: 201,
          note: { ...registration(list, 5).note, result: "registered" },
        }),
      "registration of first: result is registered, expected DRIVER_REGISTRATION_INVALID",
    ],
    [
      "wrong_codes",
      "the database counted another number of wrong codes",
      (list) => (stored(list, "code_closed").wrongCodes = 4),
      "database code_closed: wrong codes of first is 4, expected 5",
    ],
    [
      "browser",
      "opening the page used the invitation up",
      (list) => (stored(list, "opened_in_browser").invitation = "used"),
      "database opened_in_browser: invitation of first is used, expected pending",
    ],
    [
      "browser",
      "the page was opened twice only",
      (list) =>
        list.splice(
          list.findIndex((one) => one.path === "browser_page"),
          1,
        ),
      "missing: ",
    ],
    [
      "expired",
      "the refusal is shown, but a device was bound",
      (list) =>
        stored(list, "end").bindings.push({
          session: "session-98",
          device: "device-98",
          status: "active",
        }),
      "database end: number of bindings of first is 1, expected 0",
    ],
    [
      "expired",
      "the invitation had not expired",
      (list) => (stored(list, "expired").expired = false),
      "database expired: expired of first is false, expected true",
    ],
    [
      "suspended",
      "the refusal is shown, but a device was bound",
      (list) =>
        stored(list, "end").bindings.push({
          session: "session-98",
          device: "device-98",
          status: "active",
        }),
      "database end: number of bindings of first is 1, expected 0",
    ],
    [
      "suspended",
      "the API refused for another reason",
      (list) =>
        (registration(list).note.result = "DRIVER_REGISTRATION_INVALID"),
      "registration of first: result is DRIVER_REGISTRATION_INVALID, expected DRIVER_AUTH_SUSPENDED",
    ],
  ];
  it.each(cases)("%s: %s", (name, _what, change, problem) => {
    const list = events().filter((event) => event.scenario === name);
    change(list);
    const judged = checkScenario(name, list);
    expect(judged.passed).toBe(false);
    expect(judged.problems.join("\n")).toContain(problem);
    expect(
      receiptOf({
        events: [
          ...events().filter((event) => event.scenario !== name),
          ...list,
        ],
      }).passed,
    ).toBe(false);
  });

  it.each(NAMES)("%s: one more registration at the end fails it", (name) => {
    const list = events().filter((event) => event.scenario === name);
    const more = events().find((event) => event.path === REGISTER_PATH)!;
    list.push({ ...more, scenario: name, seq: 9999 });
    expect(checkScenario(name, list).problems).toEqual([
      "a registration nobody asked for at the end",
    ]);
  });
});

describe("the API's address in the emulator", () => {
  it("knows every API address in the App's source", () => {
    const found = new Set<string>();
    for (const file of ["app.json", "app.config.ts", "eas.json", "lib", "app"])
      for (const one of file.includes(".")
        ? [file]
        : readdirSync(path.join(ROOT, "apps/driver-app", file), {
            recursive: true,
          })
            .map((name) => `${file}/${name}`)
            .filter((name) => /\.tsx?$/.test(name)))
        for (const [, name] of read(`apps/driver-app/${one}`).matchAll(
          /https:\/\/([a-z0-9.-]+)/g,
        ))
          found.add(name!);
    found.delete("www.google.com"); // opens Google Maps; it is no API
    expect([...found].sort()).toEqual([HOST, ...REFUSED_HOSTS].sort());
  });

  it("refuses the others and fails the receipt", async () => {
    const other = await createRun();
    try {
      const answer = await other.ask({
        method: "POST",
        path: REGISTER_PATH,
        host: REFUSED_HOSTS[0]!,
        body: { activationToken: "x" },
      });
      expect(answer.status).toBe(421);
      const receipt = receiptOf({
        events: [...events(), ...other.local.events],
      });
      expect(receipt.requestsToOtherAddresses).toEqual([
        `POST ${REFUSED_HOSTS[0]}${REGISTER_PATH}`,
      ]);
      expect(receipt.scenarios.every((one: any) => one.passed)).toBe(true);
      expect(receipt.passed).toBe(false);
    } finally {
      other.close();
    }
  });

  it("stops before the build when a name leads outside", () => {
    stub(
      "adb",
      `case "$*" in
        *cmp*) ;;
        *"ping -c 1 -w 1 ${HOST} "*) echo "PING ${HOST} (34.143.77.2) 56(84) bytes of data." ;;
      esac`,
    );
    stub("pnpm", `echo built > "${work}/built"`);
    writeFileSync(path.join(work, "app-ca-name"), "x");
    const { status, text } = run("build_app");
    expect(status).not.toBe(0);
    expect(text).toContain(
      `${HOST} resolves to 34.143.77.2 instead of this runner`,
    );
    expect(existsSync(path.join(work, "built"))).toBe(false);
  });

  // Run 51847282207 stopped before the first scenario: Android was starting an
  // app, so two processes were called zygote64.
  describe("while Android is starting an app", () => {
    const ZYGOTE = "700";
    const COPY = "4100";
    /** The emulator's files, and the script's own command run on them. */
    function phone(sees: Record<string, "ours" | "the image's">) {
      const put = (file: string, text: string) => {
        mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
        writeFileSync(path.join(work, file), text);
      };
      put("app-ca-name", "0a1b2c3d.0\n");
      put("phone/hosts", "ours");
      put("phone/app-ca.pem", "ours");
      for (const [process, files] of Object.entries(sees)) {
        const parent = process === ZYGOTE ? "1" : ZYGOTE;
        put(`proc/${process}/status`, `Name:\tmain\nPPid:\t${parent}\n`);
        const etc = `proc/${process}/root/system/etc`;
        put(`${etc}/hosts`, files);
        put(`${etc}/security/cacerts/0a1b2c3d.0`, files);
      }
      stub("pidof", `echo ${Object.keys(sees).reverse().join(" ")}`);
      stub(
        "adb",
        `command="\${*: -1}"
case "$command" in
  *zygote64*)
    command="\${command//\\/proc\\//${work}/proc/}"
    exec sh -c "\${command//\\/data\\/local\\/tmp\\/driver/${work}/phone}" ;;
  "ping "*) set -- $command; echo "PING $6 (10.0.2.2) 56(84) bytes of data." ;;
esac`,
      );
      return run("answers_over_https() { :; }; check_host_names");
    }

    it("asks zygote, not the app that is still called like it", () => {
      const { status, text } = phone({
        [ZYGOTE]: "ours",
        [COPY]: "the image's",
      });
      expect(text).toBe("Every host name answers from this runner.\n");
      expect(status).toBe(0);
    });

    it.each([
      ["zygote does not see the files", { [ZYGOTE]: "the image's" }],
      [
        "only the new app sees them",
        { [ZYGOTE]: "the image's", [COPY]: "ours" },
      ],
      ["zygote is not there", { [COPY]: "ours" }],
    ] as const)("still stops when %s", (_what, sees) => {
      const { status, text } = phone(sees as Parameters<typeof phone>[0]);
      expect(status).not.toBe(0);
      expect(text).toContain("apps in the emulator do not get the host names");
      expect(text).not.toContain("Every host name answers");
    });
  });
});

describe("the messages the drivers receive", () => {
  const link = `https://${HOST}/driver-activate#token=${"Ab_-".repeat(10)}xyz`;

  it("reads the link and the code from the API's own email", async () => {
    const received: string[][] = [];
    const server = net.createServer((socket) =>
      service.receiveMail(socket, (to, text) => received.push([to, text])),
    );
    const port = await listen(server);
    try {
      const outcome = await createDriverOnboardingTransport({
        DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED: "true",
        MAILPIT_SMTP_PORT: String(port),
      } as unknown as NodeJS.ProcessEnv).send("email", randomUUID(), {
        recipient: "driver-1@driver-activation.invalid",
        registrationCode: "012345",
        activationToken: `${"Ab_-".repeat(10)}xyz`,
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      expect(outcome).toEqual({ status: "accepted" });
    } finally {
      server.close();
    }
    expect(received).toHaveLength(1);
    expect(received[0]![0]).toBe("driver-1@driver-activation.invalid");
    expect(service.readMessage(received[0]![1]!)).toEqual({
      token: `${"Ab_-".repeat(10)}xyz`,
      code: "012345",
    });
  });

  it("takes an SMS over as Mitake does", async () => {
    const received: string[][] = [];
    const server = http.createServer((request, response) =>
      service.receiveSms(request, response, (to, text) =>
        received.push([to, text]),
      ),
    );
    const port = await listen(server);
    try {
      const answer = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        body: new URLSearchParams({
          dstaddr: "0900000101",
          smbody: `啟用 App ${link}\x06六位數註冊碼 012345，限用一次`,
        }),
      });
      expect(await answer.text()).toContain("statuscode=1");
    } finally {
      server.close();
    }
    expect(received[0]![0]).toBe("0900000101");
    expect(service.readMessage(received[0]![1]!)?.code).toBe("012345");
  });

  it.each([
    ["no link", "六位數註冊碼 012345"],
    ["no code", link],
    ["seven digits", `${link} 驗證碼 0123456`],
    ["another address", `${link.replace(HOST, "example.org")} 驗證碼 012345`],
  ])("does not make a proof out of a message with %s", (_what, text) => {
    expect(service.readMessage(text)).toBeNull();
  });
});

describe("what stays private", () => {
  const driver = {
    mobile: "0900000101",
    email: "driver-1@driver-activation.invalid",
    code: "012345",
    token: "t".repeat(43),
  };
  const secrets = service.waysToWrite(driver);

  it.each([
    ["the link's secret", `opened #token=${driver.token}`],
    ["the code", `{"code":"012345"}`],
    ["the mobile", "to 0900000101"],
    ["the mobile with spaces", "0900 000 101"],
    ["the mobile with its country code", "+886900000101"],
    ["the email", driver.email],
    ["a link nobody knows", `#token=${"u".repeat(43)}`],
    ["a session token", `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl`],
    ["a refresh token", `drvrefresh_${"r".repeat(43)}`],
  ])("removes %s", (_what, text) => {
    expect(service.holdsSecret(text, secrets)).toBe(true);
    const clean = service.scrub(text, secrets);
    expect(clean).toContain("[removed]");
    expect(service.holdsSecret(clean, secrets)).toBe(false);
  });

  it("does not take six digits of a longer number for the code", () => {
    expect(service.holdsSecret("at 1012345678 ms", secrets)).toBe(false);
    expect(service.scrub("nothing", [])).toBe("nothing");
  });

  function privateFiles(files: Record<string, string>) {
    const from = path.join(work, "private");
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(from, name)), { recursive: true });
      writeFileSync(path.join(from, name), text);
    }
    return from;
  }
  const published = (to: string) =>
    readdirSync(to, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path.relative(to, path.join(entry.parentPath, entry.name)),
      )
      .sort();

  it("publishes scrubbed logs, clean records and checked pictures only", () => {
    const from = privateFiles({
      "receipt.json": "{}",
      "events.json": "[]",
      "screen-results.tsv": "cold_start\tpassed\n",
      "api.log": `sent to ${driver.mobile}`,
      "maestro/cold_start_workspace_9/maestro.log": `typed ${driver.code}`,
      "maestro/cold_start_workspace_9/commands-x.json": "{}",
      "maestro/cold_start_workspace_9/screenshot-❌-1.png": "x",
      "screens/cold_start_workspace_first.png": "x",
      "other.json": "{}",
    });
    const to = path.join(work, "public");
    expect(service.publish(from, to, secrets)).toEqual([]);
    expect(published(to)).toEqual([
      "api.log",
      "events.json",
      "maestro-cold_start_workspace_9-maestro.log",
      "receipt.json",
      "screen-results.tsv",
      "screens/cold_start_workspace_first.png",
    ]);
    expect(readFileSync(path.join(to, "api.log"), "utf8")).toBe(
      "sent to [removed]",
    );
  });

  it("refuses a record that holds a secret", () => {
    const from = privateFiles({
      "receipt.json": `{"code":"${driver.code}"}`,
      "events.json": "[]",
    });
    const to = path.join(work, "public");
    expect(service.publish(from, to, secrets)).toEqual(["receipt.json"]);
    expect(published(to)).toEqual(["events.json"]);
  });

  it("the script fails, but still stops everything and deletes the private files", () => {
    privateFiles({ "receipt.json": `{"code":"${driver.code}"}` });
    writeFileSync(path.join(work, "secrets"), `${driver.code}\n`);
    stub("adb", ":");
    const { status, text } = run("stop_all");
    expect(status).toBe(1);
    expect(text).toContain("receipt.json holds a secret");
    expect(existsSync(path.join(work, "private"))).toBe(false);
    expect(existsSync(path.join(work, "secrets"))).toBe(false);
    expect(published(path.join(work, "evidence"))).toEqual([]);
  });

  it("takes a picture only while no secret is on the screen", async () => {
    const other = await createRun();
    try {
      await other.tell("prepare");
      await other.tell("scenario/cold_start");
      const secret = other.local.secrets().find((one) => /^\d{10}$/.test(one))!;
      other.phone.texts = `<node text="${secret}"/>`;
      expect(await other.tell("picture/refused")).toEqual({
        taken: false,
        reason: "secret",
      });
      expect(other.phone.pictures).toBe(0);
      other.phone.texts = "";
      expect(await other.tell("picture/refused")).toEqual({ taken: true });
      expect(other.pictures).toEqual(["cold_start_refused.png"]);
      expect((await other.control("picture/..%2Fx")).status).toBe(500);
    } finally {
      other.close();
    }
  });

  it("does not repeat the link when a command of the emulator fails", async () => {
    const other = await createRun();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await other.tell("prepare");
      await other.tell("scenario/cold_start");
      let link = "";
      const phone = service.createPhone({
        adb: async (args) => {
          const command = args.join(" ");
          if (!command.includes("am start")) return "";
          link = command;
          throw new Error(`Command failed: adb ${command}`);
        },
        pause: 1,
      });
      other.phone.texts = "";
      const failing = service.scrub(
        await phone
          .open(`https://${HOST}/driver-activate#token=${"v".repeat(43)}`)
          .then(() => "", String),
        [],
      );
      expect(link).toContain("v".repeat(43));
      expect(failing).toContain("Command failed");
      expect(failing).not.toContain("v".repeat(43));
      expect((await other.control("type/nothing")).body.error).toBe(
        "there is nothing like that to type",
      );
    } finally {
      error.mockRestore();
      other.close();
    }
  });
});

describe("the phone", () => {
  function recorded(answers: (command: string) => string) {
    const commands: string[] = [];
    const phone = service.createPhone({
      adb: async (args) => {
        commands.push(args.join(" "));
        return answers(args.join(" "));
      },
      apk: "/tmp/app.apk",
      pause: 1,
    });
    return { phone, commands };
  }
  const resumed = (app: string) =>
    `  topResumedActivity=ActivityRecord{1a2b u0 ${app}/.MainActivity t12}\n`;

  it("opens a link as a message app does: no app is named", async () => {
    const { phone, commands } = recorded((command) =>
      command.includes("pm path") ? "package:/data/app/base.apk" : resumed(APP),
    );
    await phone.open(`https://${HOST}/driver-activate#token=x`);
    expect(commands).toContain(
      `shell pm set-app-links --package ${APP} 2 ${HOST}`,
    );
    const start = commands.find((command) => command.includes("am start"))!;
    expect(start).toBe(
      `shell am start -W -a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d 'https://${HOST}/driver-activate#token=x'`,
    );
    expect(start).not.toContain(APP);
  });

  it("does not approve a domain for an App that is not there", async () => {
    const { phone, commands } = recorded((command) =>
      command.includes("pm path") ? "" : resumed(BROWSER),
    );
    await phone.open(`https://${HOST}/driver-activate`);
    expect(commands.join("\n")).not.toContain("set-app-links");
  });

  it("reads the screen again while it still moves", async () => {
    let tries = 0;
    const { phone } = recorded(() =>
      (tries += 1) < 3 ? "" : "<hierarchy></hierarchy>",
    );
    expect(await phone.texts()).toBe("<hierarchy></hierarchy>");
    expect(tries).toBe(3);
  });

  it("does not take a failed clearing or installing for done", async () => {
    const { phone } = recorded(() => "Failed");
    await expect(phone.become("cleared")).rejects.toThrow("clearing the App");
    await expect(phone.become("installed")).rejects.toThrow(
      "installing the App",
    );
  });
});

describe("the script and the flow", () => {
  const flow = read(`${CHECK}/activation-flow.yaml`);
  const script = read(`${CHECK}/run-emulator.sh`);

  it("has a part of the flow for every step, and a mark for every judged screen", () => {
    const [, commands] = yaml.loadAll(flow) as [object, object[]];
    expect(commands.length).toBeGreaterThan(0);
    const seen = new Set(
      Object.values(steps)
        .flat()
        .filter(([what]) => what === "see")
        .map(([, step]) => step!),
    );
    for (const step of seen)
      expect(flow, step).toMatch(
        new RegExp(
          `STEP == '${step}'|\\[[^\\]]*'${step}'[^\\]]*\\]\\.includes`,
        ),
      );
    const marks = new Set(
      [...flow.matchAll(/\/mark\/(\w+)/g)].map(([, mark]) => mark),
    );
    for (const { caller, path: screen } of events())
      if (caller === "screen")
        expect(marks).toContain(screen.replace(/^workspace_.*/, "workspace_"));
  });

  it("asserts whole texts of the product", () => {
    const product = [
      "apps/driver-app/lib/translations.ts",
      "apps/driver-app/lib/strings.ts",
      "apps/driver-app/lib/api-client.ts",
      "apps/driver-app/app/driver-activate.tsx",
      "apps/driver-app/app/onboarding.tsx",
      "apps/api/src/modules/auth/driver-activation-links.controller.ts",
    ]
      .map(read)
      .join("\n");
    const texts = [
      ...flow.matchAll(
        /^\s+(?:- )?(?:visible|notVisible|element|text|tapOn|assertVisible|assertNotVisible): (\S.*)$/gm,
      ),
    ].flatMap(([, text]) => text!.split("|"));
    expect(texts.length).toBeGreaterThan(20);
    // Maestro compares whole texts, so a part of a product text is not enough.
    const isWhole = (text: string) =>
      new RegExp(
        `(?:["'\`>]|^\\s*)${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:["'\`<]|\\s*$)`,
        "m",
      ).test(product);
    expect(texts.filter((text) => !isWhole(text))).toEqual([]);
    expect(isWhole("手動註冊請核對車隊登記手機")).toBe(false);
  });

  // The App stood on a page that says the connection is bad, and only a tap on
  // the tab led to the workspace. A driver who opens the link must not need it.
  it("wants the workspace to come up by itself, before a tab is tapped", () => {
    const [, commands] = yaml.loadAll(flow) as [object, any[]];
    const step = commands.find(
      ({ runFlow }) => runFlow.when.true === "${STEP == 'workspace'}",
    ).runFlow.commands as any[];
    const shown = step.findIndex(
      ({ extendedWaitUntil }) =>
        extendedWaitUntil?.visible === "建議動作|下一步動作",
    );
    const tapped = step.findIndex(({ tapOn }) => tapOn);
    expect(shown).toBeGreaterThanOrEqual(0);
    expect(tapped).toBeGreaterThan(shown);
  });

  it("never lets Maestro start the App, which would grant permissions", () => {
    expect(flow.replace(/^ *#.*$/gm, "")).not.toContain("launchApp");
  });

  it("goes on to the next scenario after a failed step, and reports it", () => {
    stub("adb", ":");
    // The local service: every step works but the first opening of a link.
    stub(
      "curl",
      `case "$*" in *open/first*) echo '{"error":"no"}'; exit 22 ;; *) echo '{"taken":true}' ;; esac`,
    );
    const { status, text } = run("run_scenario cold_start; echo went on");
    expect(status, text).toBe(0);
    expect(text).toContain('open/first: {"error":"no"}');
    expect(text).toContain("cold_start: screen failed");
    expect(text).toContain("went on");
    expect(
      readFileSync(path.join(work, "private/screen-results.tsv"), "utf8"),
    ).toBe("cold_start\tfailed\n");
  });

  it("refuses to run on another machine unless told to", () => {
    const { status, stderr } = spawnSync(
      "bash",
      [`${CHECK}/run-emulator.sh`, "start"],
      { cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH! } },
    );
    expect(status).toBe(2);
    expect(stderr).toContain("DRIVER_ACTIVATION_ALLOW_LOCAL=1");
  });

  it("uses the API and the App as they are in the repository", () => {
    expect(script).toContain("unchanged apps packages infra operations");
    expect(script).toContain("unset EXPO_PUBLIC_API_URL");
    expect(script).toContain("./gradlew :app:assembleRelease");
    expect(script.replace(/^ *#.*$/gm, "")).not.toMatch(/prebuild|\beas\b/);
  });
});

describe("the workflow", () => {
  const text = read(WORKFLOW);
  const workflow = yaml.load(text);
  const job = workflow.jobs.emulator;
  const commands = job.steps.map((step: any) => step.run).filter(Boolean);

  it("skips a private repository, needs no secret and tests the candidate", () => {
    expect(job.if).toBe("${{ !github.event.repository.private }}");
    expect(text).not.toMatch(/secrets\.|EAS_TOKEN|EXPO_TOKEN/);
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(job.steps[0].with).toEqual({
      ref: "${{ github.event.pull_request.head.sha }}",
      "persist-credentials": false,
    });
    for (const step of job.steps)
      if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
  });

  it("checks the address before the build, and always stops and publishes", () => {
    expect(commands.slice(-5)).toEqual([
      "$RUN build-api",
      "$RUN start",
      "$RUN build-app",
      "$RUN test",
      "$RUN stop",
    ]);
    const [stop, upload] = job.steps.slice(-2);
    expect([stop.if, upload.if]).toEqual([
      "${{ always() }}",
      "${{ always() }}",
    ]);
    expect(upload.with.path).toBe(
      "${{ runner.temp }}/driver-native-android-activation/evidence",
    );
  });

  it("runs for a change of the check itself or of what it borrows", () => {
    const { paths } =
      workflow.on?.pull_request ?? workflow[true as any].pull_request;
    expect(paths).toEqual(
      expect.arrayContaining([
        WORKFLOW,
        `${CHECK}/**`,
        "tests/e2e/pax-native-android-return/run-emulator.sh",
        "apps/driver-app/**",
      ]),
    );
  });
});
