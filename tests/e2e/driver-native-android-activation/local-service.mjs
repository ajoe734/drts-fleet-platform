/**
 * What the driver App's activation check needs around the real API:
 *
 * - enrols the drivers through the real approval, and receives the real SMS and
 *   email on this machine to learn each driver's link and code;
 * - answers https://api.smarttransport.tw in the emulator, passes every request
 *   on to the real apps/api unchanged, and writes down what was asked;
 * - reads the bindings from PostgreSQL;
 * - judges every scenario from the screen, the requests and the database.
 *
 * It never answers for the API. Links, codes, contacts and session tokens stay
 * in this process and in a private file; events and receipt only hold labels.
 */
import { execFile, fork } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { createSecureContext } from "node:tls";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

export const TASK_ID = "DRV-ONB-012-DEV-4";
export const PARENT_TASK_ID = "DRV-ONB-012";
export const HOST = "api.smarttransport.tw";
/** The other real API addresses in the App. They lead here too, and are refused. */
export const REFUSED_HOSTS = Object.freeze([
  "drts-dev-api-r6ykdme3wa-uc.a.run.app",
  "drts-api-kdhu6wzufa-uc.a.run.app",
]);
export const APP = "com.cctechsupport.drts.driver";
export const BROWSER = "com.android.chrome";
export const ACTIVATION_PATH = "/driver-activate";
export const REGISTER_PATH = "/api/auth/driver/device/register";
const REFRESH_PATH = "/api/auth/driver/device/refresh";
/** The App's settings page asks for it, and the API answers whose it is. */
const PROFILE_PATH = "/api/driver/profile";
export const REFUSED = "DRIVER_REGISTRATION_INVALID";
export const SUSPENDED = "DRIVER_AUTH_SUSPENDED";

const SELF = fileURLToPath(import.meta.url);
const API_DIRECTORY = path.resolve(path.dirname(SELF), "../../../apps/api");

/* ------------------------------------------------- what each scenario must be */

const isRegistration = (event) =>
  event.caller === "app" &&
  event.method === "POST" &&
  event.path === REGISTER_PATH &&
  !event.host;
const isOk = (event) => event.status >= 200 && event.status < 300;
const isScript = (name) => (event) =>
  event.caller === "script" && event.path === name;

/** The App was cleared, installed or removed: nobody is signed in. */
const app = (state) => ({
  what: `the App ${state}`,
  matches: (event) => isScript("app")(event) && event.note.state === state,
});
const inBackground = {
  what: "the App put into the background",
  matches: isScript("background"),
  check: (event) =>
    event.note.front !== APP && event.note.running
      ? []
      : ["the App was not running in the background"],
};
/** An ordinary VIEW intent that names no app. */
const opens = (role, { running, by = APP }) => ({
  what: `the link of ${role} opened`,
  matches: (event) => isScript("opening")(event) && event.note.role === role,
  check(event, story) {
    const problems = [];
    if (event.note.running !== running)
      problems.push(
        running
          ? `the App was not running when the link of ${role} was opened`
          : `the App was already running when the link of ${role} was opened`,
      );
    const opened = story.events.find(
      (later) => later.seq > event.seq && isScript("opened")(later),
    );
    if (opened?.note.front !== by)
      problems.push(
        `Android opened the link of ${role} in ${opened?.note.front ?? "nothing"}, expected ${by}`,
      );
    if (running && by === APP && opened?.note.sameProcess !== true)
      problems.push("the App had been ended and started again");
    return problems;
  },
});
/**
 * The next registration the App sends. `device` says whether it must come from
 * a device not seen before in this scenario.
 */
const registers = (role, { proof, code, zero, result, device }) => ({
  what: `registration of ${role} by ${code ? `${code} code` : proof}`,
  matches: isRegistration,
  check(event, story) {
    const { note } = event;
    const problems = [];
    const expect = (name, actual, wanted) => {
      if (actual !== wanted)
        problems.push(
          `registration of ${role}: ${name} is ${actual ?? "missing"}, expected ${wanted}`,
        );
    };
    expect("driver", note.driver, story.label(role));
    expect("proof", note.proof, proof);
    if (code) expect("code", note.code, code);
    if (zero) expect("first digit 0", note.startsWithZero, true);
    expect("result", note.result, result);
    expect("success", isOk(event), result === "registered");
    if (result === "registered")
      expect("signed-in driver", note.signedInAs, story.label(role));
    const known = story.devices.includes(note.device);
    if (!note.device || known !== (device === "same"))
      problems.push(
        `registration of ${role}: it came from ${known ? "a known" : "a new"} device`,
      );
    story.devices.push(note.device);
    if (result === "registered") story.registered = { ...note, seq: event.seq };
    return problems;
  },
});
const shows = (screen) => ({
  what: `screen ${screen}`,
  matches: (event) => event.caller === "screen" && event.path === screen,
});
/**
 * Shown while the App uses the session it was given for this driver, and after
 * the API answered that session with this driver's own profile.
 */
const showsWorkspace = (role) => ({
  ...shows(`workspace_${role}`),
  check(event, story) {
    const since = story.registered?.seq ?? Infinity;
    const own = story.events.filter(
      (one) =>
        one.caller === "app" &&
        one.note?.session &&
        !isRegistration(one) &&
        one.seq > since &&
        one.seq < event.seq,
    );
    const problems = [];
    if (
      !own.some(
        (one) =>
          one.path === PROFILE_PATH &&
          isOk(one) &&
          one.note.profileOf === story.label(role),
      )
    )
      problems.push(`the API did not give the App the profile of ${role}`);
    if (own.some((one) => one.note.session !== story.registered?.session))
      problems.push(`the App used another session than the one of ${role}`);
    return problems;
  },
});
/**
 * The database at that moment. `bound`: used, with exactly one active binding,
 * which is the one the App was given. `unused`: pending, no binding at all.
 */
const stores = (moment, drivers) => ({
  what: `database ${moment}`,
  matches: (event) => event.caller === "database" && event.path === moment,
  check(event, story) {
    const problems = [];
    for (const [role, wanted] of Object.entries(drivers)) {
      const stored = event.note.drivers[story.label(role)];
      const expect = (name, actual, value) => {
        if (actual !== value)
          problems.push(
            `database ${moment}: ${name} of ${role} is ${actual ?? "missing"}, expected ${value}`,
          );
      };
      const bound = wanted.state === "bound";
      expect("invitation", stored?.invitation, bound ? "used" : "pending");
      expect("wrong codes", stored?.wrongCodes, wanted.wrongCodes ?? 0);
      expect("expired", stored?.expired, wanted.expired ?? false);
      expect("number of bindings", stored?.bindings.length, bound ? 1 : 0);
      expect("number of sessions", stored?.sessions.length, bound ? 1 : 0);
      if (bound) {
        const registration = story.events.find(
          (one) =>
            isRegistration(one) &&
            one.note.driver === story.label(role) &&
            one.note.result === "registered",
        );
        const [binding] = stored?.bindings ?? [];
        expect("binding", binding?.status, "active");
        expect("session", stored?.sessions[0]?.status, "active");
        expect("bound session", binding?.session, registration?.note.session);
        expect("bound device", binding?.device, registration?.note.device);
      }
      if (
        wanted.sameAs &&
        JSON.stringify(stored) !==
          JSON.stringify(
            story.events.find(
              (one) => one.caller === "database" && one.path === wanted.sameAs,
            )?.note.drivers[story.label(role)],
          )
      )
        problems.push(`database ${moment}: ${role} changed`);
    }
    return problems;
  },
});
const bound = { state: "bound" };
const unused = { state: "unused" };
const byLink = { proof: "link", result: "registered", device: "new" };
const linkRefused = { proof: "link", result: REFUSED, device: "new" };
const browserOpens = [
  opens("first", { running: false, by: BROWSER }),
  {
    what: "activation page loaded by the browser",
    matches: (event) =>
      event.caller === "browser" &&
      event.method === "GET" &&
      event.path === ACTIVATION_PATH &&
      isOk(event),
  },
  shows("browser_page"),
];
const wrongCode = [
  registers("first", {
    proof: "code",
    code: "wrong",
    result: REFUSED,
    device: "same",
  }),
  shows("refused"),
];

/**
 * Every scenario has drivers of its own, and runs its steps in this order. A
 * registration that is not in the list fails it.
 */
export const SCENARIOS = Object.freeze({
  cold_start: {
    acceptance:
      "App 未啟動時開啟連結可完成驗證並進入同一位司機的工作台；資料庫只有一筆裝置綁定",
    roles: ["first"],
    steps: [
      app("cleared"),
      opens("first", { running: false }),
      registers("first", byLink),
      showsWorkspace("first"),
      stores("end", { first: bound }),
    ],
  },
  background: {
    acceptance: "App 在背景且未登入時開啟另一組邀請的連結也能完成綁定",
    roles: ["first"],
    steps: [
      app("cleared"),
      shows("signed_out"),
      inBackground,
      opens("first", { running: true }),
      registers("first", byLink),
      showsWorkspace("first"),
      stores("end", { first: bound }),
    ],
  },
  replayed_link: {
    acceptance:
      "清除 App 資料取得新裝置識別後重開同一連結會被拒絕；綁定仍只有一筆",
    roles: ["first"],
    steps: [
      app("cleared"),
      opens("first", { running: false }),
      registers("first", byLink),
      showsWorkspace("first"),
      stores("bound", { first: bound }),
      app("cleared"),
      opens("first", { running: false }),
      registers("first", linkRefused),
      shows("refused"),
      stores("end", { first: { ...bound, sameAs: "bound" } }),
    ],
  },
  signed_in: {
    acceptance:
      "已有司機登入時開啟另一位司機的連結會顯示已有司機登入；原工作階段不變且未送出註冊請求；該邀請仍可在另一次全新安裝中使用",
    roles: ["first", "second"],
    steps: [
      app("cleared"),
      opens("first", { running: false }),
      registers("first", byLink),
      showsWorkspace("first"),
      stores("signed_in", { first: bound, second: unused }),
      inBackground,
      opens("second", { running: true }),
      shows("already_signed_in"),
      showsWorkspace("first"),
      stores("kept", {
        first: { ...bound, sameAs: "signed_in" },
        second: unused,
      }),
      app("installed"),
      opens("second", { running: false }),
      registers("second", byLink),
      showsWorkspace("second"),
      stores("end", {
        first: { ...bound, sameAs: "signed_in" },
        second: bound,
      }),
    ],
  },
  manual_code: {
    acceptance:
      "以 0 開頭的六位數代碼加建檔手機可手動綁定；之後開啟同組連結會被拒絕",
    roles: ["first"],
    steps: [
      app("cleared"),
      shows("signed_out"),
      registers("first", {
        proof: "code",
        code: "right",
        zero: true,
        result: "registered",
        device: "new",
      }),
      showsWorkspace("first"),
      stores("bound", { first: bound }),
      app("cleared"),
      opens("first", { running: false }),
      registers("first", linkRefused),
      shows("refused"),
      stores("end", { first: { ...bound, sameAs: "bound" } }),
    ],
  },
  wrong_codes: {
    acceptance:
      "同一邀請輸錯代碼五次後正確代碼也被拒絕；原連結仍可完成一次綁定",
    roles: ["first"],
    steps: [
      app("cleared"),
      shows("signed_out"),
      registers("first", {
        proof: "code",
        code: "wrong",
        result: REFUSED,
        device: "new",
      }),
      shows("refused"),
      ...Array.from({ length: 4 }, () => wrongCode).flat(),
      registers("first", {
        proof: "code",
        code: "right",
        result: REFUSED,
        device: "same",
      }),
      shows("refused"),
      stores("code_closed", { first: { ...unused, wrongCodes: 5 } }),
      inBackground,
      opens("first", { running: true }),
      registers("first", { ...byLink, device: "same" }),
      showsWorkspace("first"),
      stores("end", { first: { ...bound, wrongCodes: 5 } }),
    ],
  },
  browser: {
    acceptance:
      "用瀏覽器多次開啟啟用網址只顯示安裝或手動輸入提示；邀請未被消耗且之後 App 仍可兌換",
    roles: ["first"],
    steps: [
      app("removed"),
      ...browserOpens,
      ...browserOpens,
      ...browserOpens,
      stores("opened_in_browser", { first: unused }),
      app("installed"),
      opens("first", { running: false }),
      registers("first", byLink),
      showsWorkspace("first"),
      stores("end", { first: bound }),
    ],
  },
  expired: {
    acceptance: "過期邀請的連結顯示拒絕提示；資料庫沒有新綁定",
    roles: ["first"],
    steps: [
      stores("expired", { first: { ...unused, expired: true } }),
      app("cleared"),
      opens("first", { running: false }),
      registers("first", linkRefused),
      shows("refused"),
      stores("end", { first: { ...unused, expired: true } }),
    ],
  },
  suspended: {
    acceptance: "停權司機的連結顯示拒絕提示；資料庫沒有新綁定",
    roles: ["first"],
    steps: [
      {
        what: "the driver suspended through the API",
        matches: (event) =>
          event.caller === "service" && event.path === "suspended",
      },
      app("cleared"),
      opens("first", { running: false }),
      registers("first", { ...linkRefused, result: SUSPENDED }),
      shows("suspended"),
      stores("end", { first: unused }),
    ],
  },
});

/** Judges one scenario from the requests, the screen marks and the database. */
export function checkScenario(name, allEvents) {
  const { roles, steps } = SCENARIOS[name];
  const events = allEvents.filter((event) => event.scenario === name);
  const story = {
    events,
    devices: [],
    registered: null,
    label: (role) => `${name}/${role}`,
  };
  const start = stores(
    "start",
    Object.fromEntries(roles.map((role) => [role, unused])),
  );
  const problems = [];
  const sequence = [];
  let next = 0;
  for (const step of [start, ...steps]) {
    const found = events.findIndex(
      (event, index) => index >= next && step.matches(event),
    );
    if (found === -1) {
      problems.push(`missing: ${step.what}`);
      break;
    }
    if (events.slice(next, found).some(isRegistration))
      problems.push(`a registration nobody asked for before: ${step.what}`);
    problems.push(...(step.check?.(events[found], story) ?? []));
    sequence.push({ seq: events[found].seq, step: step.what });
    next = found + 1;
  }
  if (events.slice(next).some(isRegistration) && problems.length === 0)
    problems.push("a registration nobody asked for at the end");
  return { passed: problems.length === 0, problems, sequence };
}

/* ----------------------------------------------------------------- receipt */

export function buildReceipt({ build, prepared, screens, events }) {
  const scenarios = Object.entries(SCENARIOS).map(([name, { acceptance }]) => {
    const screen = screens[name] ?? "not_run";
    const { passed, problems, sequence } = checkScenario(name, events);
    return {
      scenario: name,
      acceptance,
      passed: passed && screen === "passed",
      screen,
      records: passed ? "passed" : "failed",
      problems,
      sequence,
    };
  });
  // Such as shared dev. The emulator sends them here and they are refused.
  const requestsToOtherAddresses = events
    .filter((event) => event.host && event.caller === "app")
    .map((event) => `${event.method} ${event.host}${event.path}`);
  return {
    task: TASK_ID,
    parentTask: PARENT_TASK_ID,
    ...build,
    backend: {
      api: "apps/api of the tested commit, unchanged, built and started on this runner",
      database:
        "an empty PostgreSQL of this runner with every migration applied",
      ...prepared,
    },
    limits: [
      "The drivers' submissions were stored as already sent; the real API reviewed and approved them.",
      "The real delivery service sent every SMS and email to this runner. Its schedule and that schedule's permission were not used. Nothing was sent to a provider or a person.",
      `The emulator cannot verify a domain with Google. ${HOST} was approved for the App by hand with "pm set-app-links".`,
      "The link that expired had its expiry time rewritten in the database. Nobody waited 24 hours.",
    ],
    scenarios,
    requestsToOtherAddresses,
    notVerified: {
      physicalPhone: "unverified",
      storeSigning: "unverified",
      automaticDomainVerification: "unverified",
      realSmsReceived: "unverified",
      realEmailReceived: "unverified",
      ios: "unverified",
    },
    // DRV-ONB-012 registers its acceptance itself; this check proves none of it.
    acceptanceKeysRegistered: [],
    passed:
      requestsToOtherAddresses.length === 0 &&
      scenarios.every((scenario) => scenario.passed),
  };
}

/* ----------------------------------------------------- keeping secrets private */

const isCode = (secret) => /^\d{6}$/.test(secret);
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const asPattern = (secret) =>
  // Six digits also occur inside longer numbers, which are not the code.
  isCode(secret) ? `(?<![0-9])${secret}(?![0-9])` : escapeRegExp(secret);

/** Credentials by their shape, for one this file never learned of. */
const SHAPES = [
  /token(?:=|%3[Dd])[A-Za-z0-9_-]{32,}/g,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /drvrefresh_[A-Za-z0-9_-]+/g,
];
export function scrub(text, secrets) {
  let clean = text;
  // Longest first: a number written with its country code holds the short one.
  const known = [...new Set(secrets)].sort((a, b) => b.length - a.length);
  if (known.length > 0)
    clean = clean.replace(
      new RegExp(known.map(asPattern).join("|"), "g"),
      "[removed]",
    );
  for (const shape of SHAPES) clean = clean.replace(shape, "[removed]");
  return clean;
}
export const holdsSecret = (text, secrets) => scrub(text, secrets) !== text;

/** Every way a contact may be written on a screen or in a log. */
export function waysToWrite({ mobile, email, code, token }) {
  const digits = mobile.slice(1);
  return [
    token,
    code,
    email,
    `+886${digits}`,
    `886${digits}`,
    mobile,
    digits,
    ...[" ", "-"].map((gap) =>
      [mobile.slice(0, 4), mobile.slice(4, 7), mobile.slice(7)].join(gap),
    ),
  ];
}

/**
 * Copies what may be public. Logs are scrubbed; records and pictures have to be
 * clean already. Pictures were checked before they were taken (`picture` in
 * run-emulator.sh), so only the folder it writes to is copied.
 */
export function publish(privateDir, publicDir, secrets) {
  const refused = [];
  mkdirSync(path.join(publicDir, "screens"), { recursive: true });
  const files = existsSync(privateDir)
    ? readdirSync(privateDir, { recursive: true }).map(String)
    : [];
  for (const file of files) {
    const from = path.join(privateDir, file);
    const flat = file.replaceAll("/", "-");
    if (/^screens\/[a-z_]+\.png$/.test(file))
      writeFileSync(path.join(publicDir, file), readFileSync(from));
    else if (/^(receipt|events|prepared|build)\.json$|\.tsv$/.test(file)) {
      const text = readFileSync(from, "utf8");
      if (holdsSecret(text, secrets)) refused.push(file);
      else writeFileSync(path.join(publicDir, flat), text);
    } else if (file.endsWith(".log"))
      writeFileSync(
        path.join(publicDir, flat),
        scrub(readFileSync(from, "utf8"), secrets),
      );
  }
  return refused;
}

/* --------------------------------------------- the messages the drivers receive */

/** The link and the code as the driver reads them, or nothing. */
export function readMessage(text) {
  const link = new RegExp(
    `https://${escapeRegExp(HOST)}${ACTIVATION_PATH}#token=([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])`,
  ).exec(text);
  const code = /(?:六位數註冊碼|驗證碼) (\d{6})(?!\d)/.exec(text);
  return link && code ? { token: link[1], code: code[1] } : null;
}

/** As much of SMTP as the API's local transport speaks. */
export function receiveMail(socket, deliver) {
  let recipient = "";
  let message = null;
  let rest = "";
  socket.setEncoding("utf8");
  socket.on("error", () => socket.destroy());
  socket.write("220 local\r\n");
  socket.on("data", (data) => {
    const lines = (rest + data).split("\r\n");
    rest = lines.pop();
    for (const line of lines) {
      if (message) {
        if (line !== ".") message.push(line);
        else {
          const body = message.slice(message.indexOf("") + 1).join("");
          message = null;
          deliver(recipient, Buffer.from(body, "base64").toString("utf8"));
          socket.write("250 queued as local\r\n");
        }
      } else if (/^DATA$/i.test(line)) {
        message = [];
        socket.write("354 go on\r\n");
      } else if (/^QUIT$/i.test(line)) socket.end("221 bye\r\n");
      else {
        recipient = /^RCPT TO:<(.+)>$/i.exec(line)?.[1] ?? recipient;
        socket.write("250 ok\r\n");
      }
    }
  });
}

/** Mitake's answer to one SMS it takes over. */
export function receiveSms(request, response, deliver) {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    deliver(
      form.get("dstaddr") ?? "",
      (form.get("smbody") ?? "").replaceAll("\x06", "\n"),
    );
    response.writeHead(200, { "Content-Type": "text/plain" });
    response.end("[1]\r\nmsgid=local\r\nstatuscode=1\r\nAccountPoint=1\r\n");
  });
}

/* --------------------------------------------------------------- the emulator */

function adbOf(program = "adb") {
  return (args, options = {}) =>
    new Promise((resolve, reject) => {
      execFile(
        program,
        args,
        { timeout: 180_000, maxBuffer: 64 * 1024 * 1024, ...options },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
    });
}

/** What the check does to the phone, and what Android says about it. */
export function createPhone({ adb = adbOf(), apk, pause = 500 } = {}) {
  const shell = (command) => adb(["shell", command]);
  const processId = async () =>
    String(await shell(`pidof ${APP} || true`)).trim() || null;
  const front = async () =>
    /topResumedActivity=ActivityRecord\{\S+ u0 ([^/ ]+)\//.exec(
      await shell("dumpsys activity activities"),
    )?.[1] ?? null;
  async function until(isDone, seconds = 30) {
    const end = Date.now() + seconds * 1000;
    while (!(await isDone())) {
      if (Date.now() > end) return false;
      await sleep(pause);
    }
    return true;
  }
  const isInstalled = async () =>
    String(await shell(`pm path ${APP} || true`)).includes("package:");
  const mustSucceed = (what, output) => {
    if (!String(output).includes("Success")) throw new Error(`${what} failed`);
  };
  const states = {
    /** A new phone as far as the App can tell: its data and keys are gone. */
    async cleared() {
      mustSucceed("clearing the App", await shell(`pm clear ${APP}`));
      if (!(await until(async () => (await processId()) === null)))
        throw new Error("the App still runs");
    },
    async removed() {
      if (await isInstalled())
        mustSucceed("removing the App", await adb(["uninstall", APP]));
    },
    async installed() {
      await states.removed();
      mustSucceed("installing the App", await adb(["install", apk]));
    },
  };
  return {
    processId,
    front,
    become: (state) => states[state](),
    /** The App's icon. */
    async start() {
      await shell(`am start -W -n ${APP}/.MainActivity`);
      if (!(await until(async () => (await front()) === APP)))
        throw new Error("the App did not open");
    },
    async home() {
      await shell("input keyevent KEYCODE_HOME");
      await until(async () => ![null, APP].includes(await front()));
    },
    /**
     * As a message app does it: no app is named, so Android decides. It cannot
     * verify the domain with Google here, so the domain is approved by hand.
     */
    async open(link) {
      if (await isInstalled())
        await shell(`pm set-app-links --package ${APP} 2 ${HOST}`);
      await shell(
        `am start -W -a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d '${link}'`,
      );
      await until(async () => [APP, BROWSER].includes(await front()));
    },
    closeBrowser: () => shell(`am force-stop ${BROWSER}`),
    type: (text) => shell(`input text '${text}'`),
    /** Everything written on the screen; it can only be read once it is still. */
    async texts() {
      const file = "/data/local/tmp/driver-activation-screen.xml";
      let texts = "";
      await until(async () => {
        texts = String(
          await shell(
            `rm -f ${file}; uiautomator dump ${file} > /dev/null 2>&1; cat ${file}; rm -f ${file}`,
          ).catch(() => ""),
        );
        return texts.includes("</hierarchy>");
      });
      return texts;
    },
    picture: () => adb(["exec-out", "screencap", "-p"], { encoding: "buffer" }),
  };
}

/* ----------------------------------------------------------------- service */

/** Gives each secret value a name that can be public: device-1, device-2, … */
function labeller(kind) {
  const names = new Map();
  return (value) => {
    if (!value) return null;
    if (!names.has(value)) names.set(value, `${kind}-${names.size + 1}`);
    return names.get(value);
  };
}
/** The API writes snake_case, the App camelCase. */
const field = (record, name) =>
  record?.[name] ??
  record?.[name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)];
function readJson(buffer) {
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    return null;
  }
}
export function callerOf(userAgent = "") {
  if (userAgent.startsWith("okhttp/")) return "app";
  return userAgent.includes("Chrome/") ? "browser" : "other";
}
const localMobile = (text) =>
  String(text ?? "")
    .replace(/[\s()-]/g, "")
    .replace(/^\+?886/, "0");
const hashOf = (token) => createHash("sha256").update(token).digest("hex");

export function createLocalService({
  apiPort,
  database, // { query(sql, values) }
  worker, // (action, payload) => result; see runWorker
  phone,
  keepSecret = () => {},
  keepPicture = () => {},
  // Below the 5 minutes after which Maestro gives up on a request.
  waitMs = 180_000,
  mostDrivers = 200,
}) {
  const events = [];
  const drivers = new Map(); // scenario/role to driver
  const sessions = new Map(); // access token to { driver, session }
  const secrets = new Set();
  const nameDevice = labeller("device");
  const nameSession = labeller("session");
  const nameToken = labeller("refresh-token");
  const received = { sms: 0, email: 0 };
  let scenario = "setup";
  // The App and the browser trust different CAs; see README.md.
  let audience = "app";
  let wrongCodes = 0;

  const secret = (value) => {
    if (!value || secrets.has(value)) return;
    secrets.add(value);
    keepSecret(value);
  };
  function record(caller, name, rest = {}) {
    const event = {
      seq: events.length + 1,
      at: new Date().toISOString(),
      scenario,
      caller,
      path: name,
      ...rest,
    };
    events.push(event);
    return event;
  }
  const driverOf = (role) => {
    const driver = drivers.get(`${scenario}/${role}`);
    if (!driver) throw new Error(`${scenario} has no driver ${role}`);
    return driver;
  };
  const labelOf = (matches) =>
    [...drivers].find(([, driver]) => matches(driver))?.[0] ?? "unknown";

  /* ---- drivers, through the real API and its real messages ---- */

  async function call(route, body, actor) {
    const response = await fetch(`http://127.0.0.1:${apiPort}/api${route}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-actor-type": "platform_admin",
        "x-actor-id": actor,
        "x-realm": "platform",
      },
      body: JSON.stringify(body),
    });
    const answer = await response.json();
    if (!response.ok)
      throw new Error(
        `${route} answered ${response.status} ${answer?.error?.code}`,
      );
    return answer.data;
  }
  function deliver(channel, recipient, text) {
    const proofs = readMessage(text);
    const driver = [...drivers.values()].find((one) =>
      channel === "sms"
        ? one.mobile === localMobile(recipient)
        : one.email === recipient,
    );
    if (!driver || !proofs) return;
    received[channel] += 1;
    driver.received[channel] = proofs;
  }
  async function enrol(label) {
    const number = drivers.size + 1;
    const submissionId = randomUUID();
    const at = new Date().toISOString();
    const driver = {
      name: `模擬司機 ${String(number).padStart(3, "0")}`,
      // Kept for rehearsals: no phone has these numbers, no mailbox the domain.
      mobile: `0900000${100 + number}`,
      email: `driver-${number}@driver-activation.invalid`,
      received: {},
    };
    drivers.set(label, driver);
    await worker("submit", {
      submissions: [
        {
          submissionId,
          fleetPartnerId: `fleet-activation-${number}`,
          submissionType: "driver_onboarding",
          status: "submitted",
          revisionNo: 1,
          subjectDriverId: null,
          subjectVehicleId: null,
          submittedBy: "driver-activation-fleet-user",
          submittedAt: at,
          reviewStartedBy: null,
          reviewStartedAt: null,
          reviewedBy: null,
          reviewedAt: null,
          reviewReasonCode: null,
          reviewComment: null,
          canonicalDriverId: null,
          canonicalVehicleId: null,
          canonicalContractId: null,
          canonicalPolicyId: null,
          createdAt: at,
          updatedAt: at,
        },
      ],
      driverDrafts: [
        {
          submissionId,
          name: driver.name,
          mobile: driver.mobile,
          email: driver.email,
          professionalDriverLicenseNo: `SIM-${submissionId}`,
          professionalDriverLicenseExpiry: "2097-01-01",
          taxiDriverRegistrationNo: `SIM-${submissionId}`,
          taxiDriverRegistrationArea: "TPE",
          taxiDriverRegistrationExpiry: "2097-01-01",
          supportedServiceProductCodes: ["taxi_realtime"],
          preferredVehicleSubmissionId: null,
        },
      ],
    });
    // A reviewer for each driver, so none reaches the API's rate limit.
    driver.reviewer = `driver-activation-reviewer-${number}`;
    const review = `/admin/supply-review/submissions/${submissionId}`;
    const started = await call(
      `${review}/start`,
      { expectedRevisionNo: 1, reasonCode: "documents_received" },
      driver.reviewer,
    );
    const approved = await call(
      `${review}/approve`,
      {
        expectedRevisionNo: field(started, "revisionNo"),
        reasonCode: "all_documents_valid",
      },
      driver.reviewer,
    );
    driver.id = field(approved, "canonicalDriverId");
    const { counts } = await worker("deliver");
    const { sms, email } = driver.received;
    if (
      counts.accepted !== 2 ||
      !sms ||
      sms.token !== email?.token ||
      sms.code !== email.code
    )
      throw new Error(
        `${label} did not receive one link and one code by SMS and email`,
      );
    Object.assign(driver, sms);
    waysToWrite(driver).forEach(secret);
    return driver;
  }
  /** One code in ten starts with 0; the drivers before it stay unused. */
  async function prepare() {
    for (const [name, { roles }] of Object.entries(SCENARIOS))
      if (name !== "manual_code")
        for (const role of roles) await enrol(`${name}/${role}`);
    while (drivers.size < mostDrivers) {
      const label = `spare/${drivers.size + 1}`;
      const driver = await enrol(label);
      if (!driver.code.startsWith("0")) continue;
      drivers.delete(label);
      drivers.set("manual_code/first", driver);
      return {
        driversApproved: drivers.size,
        smsReceived: received.sms,
        emailsReceived: received.email,
      };
    }
    throw new Error("no code starts with 0");
  }

  /* ---- the database, with names in place of its values ---- */

  async function readDriver(driver) {
    const rows = async (sql) => (await database.query(sql, [driver.id])).rows;
    const invitations = await rows(
      `SELECT status, expires_at <= now() AS expired,
              COALESCE((record->>'failedCodeAttempts')::int, 0) AS wrong_codes
         FROM iam.driver_device_invitations WHERE driver_id = $1`,
    );
    const bindings = await rows(
      `SELECT binding_id, device_id, status
         FROM iam.driver_device_bindings WHERE driver_id = $1 ORDER BY created_at`,
    );
    const families = await rows(
      `SELECT binding_id, current_token_hash, rotation_counter, status
         FROM iam.driver_refresh_families WHERE driver_id = $1 ORDER BY created_at`,
    );
    return {
      invitation:
        invitations.length === 1
          ? invitations[0].status
          : `${invitations.length} invitations`,
      expired: invitations[0]?.expired ?? null,
      wrongCodes: invitations[0]?.wrong_codes ?? null,
      bindings: bindings.map((row) => ({
        session: nameSession(row.binding_id),
        device: nameDevice(row.device_id),
        status: row.status,
      })),
      sessions: families.map((row) => ({
        session: nameSession(row.binding_id),
        token: nameToken(row.current_token_hash),
        renewed: row.rotation_counter,
        status: row.status,
      })),
    };
  }
  async function snapshot(moment) {
    const stored = {};
    for (const role of SCENARIOS[scenario].roles)
      stored[`${scenario}/${role}`] = await readDriver(driverOf(role));
    return record("database", moment, { note: { drivers: stored } });
  }

  /* ---- https://api.smarttransport.tw, as the emulator sees it ---- */

  function describeRegistration(body) {
    const device = nameDevice(body?.deviceId);
    if (body?.activationToken)
      return {
        proof: "link",
        driver: labelOf((one) => one.token === body.activationToken),
        device,
      };
    const mobile = localMobile(body?.registrationContact);
    const label = labelOf((one) => one.mobile === mobile);
    const code = String(body?.registrationCode ?? "");
    return {
      proof: "code",
      driver: label,
      code: code && code === drivers.get(label)?.code ? "right" : "wrong",
      startsWithZero: code.startsWith("0"),
      device,
    };
  }
  /** Remembers whose tokens these are, before the App can use them. */
  function learnSession(data) {
    const accessToken = field(data, "accessToken");
    const refreshToken = field(data, "refreshToken");
    if (!accessToken || !refreshToken) return {};
    secret(accessToken);
    secret(refreshToken);
    const owner = {
      driver: labelOf((one) => one.id === field(data, "driverId")),
      session: nameSession(field(data, "bindingId")),
    };
    sessions.set(accessToken, owner);
    return { ...owner, token: nameToken(hashOf(refreshToken)) };
  }
  function handlePublic(request, response) {
    const { pathname } = new URL(request.url, `https://${HOST}`);
    const caller = callerOf(request.headers["user-agent"]);
    const host = String(request.headers.host ?? "").replace(/:\d+$/, "");
    const event = record(caller, pathname, {
      method: request.method,
      status: null,
    });
    if (host !== HOST) {
      event.host = REFUSED_HOSTS.includes(host) ? host : "another host";
      event.status = 421;
      response.writeHead(421).end();
      return;
    }
    const bearer = /^Bearer (.+)$/i.exec(request.headers.authorization ?? "");
    if (bearer)
      event.note = sessions.get(bearer[1]) ?? {
        driver: "unknown",
        session: "unknown",
      };
    // Their answers are read whole; nothing is changed.
    const isRead =
      request.method === "POST"
        ? [REGISTER_PATH, REFRESH_PATH].includes(pathname)
        : pathname === PROFILE_PATH;

    const forward = http.request(
      {
        host: "127.0.0.1",
        port: apiPort,
        method: request.method,
        path: request.url,
        headers: request.headers,
      },
      (answer) => {
        const finish = () => {
          event.status = answer.statusCode;
        };
        if (!isRead) {
          response.writeHead(answer.statusCode, answer.rawHeaders);
          answer.pipe(response);
          finish();
          return;
        }
        const chunks = [];
        answer.on("data", (chunk) => chunks.push(chunk));
        answer.on("end", () => {
          const body = Buffer.concat(chunks);
          const json = readJson(body);
          if (pathname === PROFILE_PATH) {
            const driverId = field(json?.data, "driverId");
            const profileOf = labelOf((one) => one.id === driverId);
            event.note = { ...event.note, profileOf };
          } else {
            const { driver, ...session } = learnSession(json?.data);
            event.note = {
              ...event.note,
              ...session,
              // Beside the driver whose proof it was, for a registration.
              ...(driver ? { signedInAs: driver } : {}),
              result: driver
                ? "registered"
                : (json?.error?.code ?? "unreadable"),
            };
          }
          finish();
          response.writeHead(answer.statusCode, answer.rawHeaders);
          response.end(body);
        });
      },
    );
    forward.on("error", (error) => {
      event.status = 502;
      event.error = error.code ?? "failed";
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    });
    if (!isRead) {
      request.pipe(forward);
      return;
    }
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      if (pathname === REGISTER_PATH)
        event.note = describeRegistration(readJson(body));
      forward.end(body);
    });
  }

  /* ---- what run-emulator.sh and the Maestro flow ask for ---- */

  const actions = {
    health: () => ({}),
    events: () => events,
    prepare,
    async scenario(name) {
      if (!SCENARIOS[name]) throw new Error("there is no such scenario");
      scenario = name;
      wrongCodes = 0;
      return snapshot("start");
    },
    snapshot,
    mark: (name) => record("screen", name),
    async app(state) {
      audience = state === "removed" ? "browser" : "app";
      await phone.become(state);
      return record("script", "app", { note: { state } });
    },
    async start() {
      await phone.start();
      return record("script", "started");
    },
    async background() {
      await phone.home();
      const note = {
        front: await phone.front(),
        running: (await phone.processId()) !== null,
      };
      return record("script", "background", { note });
    },
    async open(role) {
      const link = `https://${HOST}${ACTIVATION_PATH}#token=${driverOf(role).token}`;
      const before = await phone.processId();
      // Noted first: the App may send its request before `open` returns.
      record("script", "opening", { note: { role, running: before !== null } });
      await phone.open(link);
      const after = await phone.processId();
      return record("script", "opened", {
        note: {
          role,
          front: await phone.front(),
          sameProcess: before !== null && before === after,
        },
      });
    },
    /** The page without a link's secret, for a picture with the address in it. */
    async "open-page"() {
      await phone.open(`https://${HOST}${ACTIVATION_PATH}`);
      return record("script", "opened_page");
    },
    async "close-browser"() {
      await phone.closeBrowser();
      return {};
    },
    /** Typed from here, so that no secret reaches Maestro or its log. */
    async type(what) {
      const { mobile, code } = driverOf("first");
      if (what === "wrong-code") wrongCodes += 1;
      const text = {
        contact: mobile,
        code,
        "wrong-code": String((Number(code) + wrongCodes) % 1_000_000).padStart(
          6,
          "0",
        ),
      }[what];
      if (!text) throw new Error("there is nothing like that to type");
      await phone.type(text);
      return {};
    },
    /** Until the App has the answers to this many registrations. */
    async wait(count) {
      const until = Date.now() + waitMs;
      const answered = () =>
        events.filter(
          (event) =>
            event.scenario === scenario &&
            isRegistration(event) &&
            event.status !== null,
        ).length;
      while (answered() < Number(count) && Date.now() < until) await sleep(100);
      return { answered: answered() };
    },
    async expire(role) {
      const past = new Date(Date.now() - 60_000).toISOString();
      const { rowCount } = await database.query(
        `UPDATE iam.driver_device_invitations
            SET expires_at = $2::timestamptz,
                record = jsonb_set(record, '{expiresAt}', to_jsonb($3::text))
          WHERE driver_id = $1`,
        [driverOf(role).id, past, past],
      );
      if (rowCount !== 1) throw new Error("there is not one invitation");
      return {};
    },
    async suspend(role) {
      const driver = driverOf(role);
      const answer = await call(
        `/regulatory-registry/drivers/${driver.id}/lifecycle`,
        { lifecycleStatus: "suspended", reason: "driver activation check" },
        driver.reviewer,
      );
      const status = field(answer, "lifecycleStatus");
      if (status !== "suspended")
        throw new Error("the driver is not suspended");
      return record("service", "suspended", { note: { role } });
    },
    /** Only when nothing on the screen is secret, before and after it is taken. */
    async picture(name) {
      if (!/^[a-z_]+$/.test(name)) throw new Error("not a name for a picture");
      const isClean = async () => {
        const texts = String(await phone.texts());
        if (!texts.includes("</hierarchy>"))
          throw new Error("the texts on the screen could not be read");
        return !holdsSecret(texts, [...secrets]);
      };
      if (!(await isClean())) return { taken: false, reason: "secret" };
      const picture = await phone.picture();
      if (!(await isClean())) return { taken: false, reason: "secret" };
      keepPicture(`${scenario}_${name}.png`, picture);
      return { taken: true };
    },
  };
  async function handleControl(request, response) {
    const [, action, argument] = request.url.split("/");
    const reply = (status, body) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (!Object.hasOwn(actions, action))
      return reply(404, { error: "unknown control action" });
    try {
      return reply(200, await actions[action](argument));
    } catch (error) {
      // A failed adb command repeats what it was asked, such as a link.
      const message = scrub(String(error?.message ?? error), [...secrets]);
      console.error(`${action}: ${message}`);
      return reply(500, { error: message });
    }
  }

  return {
    events,
    deliver,
    handlePublic,
    handleControl,
    audience: () => audience,
    secrets: () => [...secrets],
  };
}

/* ------------------------------------------------------- the API's own classes */

/**
 * A second process of the real API without its HTTP side. The fleet's upload of
 * scanned documents and the scheduler's Google identity do not exist here, so it
 * stores the submission and runs the delivery that the scheduler would ask for.
 */
async function runWorker() {
  const require = createRequire(path.join(API_DIRECTORY, "package.json"));
  const load = (file) => require(path.join(API_DIRECTORY, "dist", file));
  require("reflect-metadata");
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = load("app.module.js");
  const { SupplySubmissionRepository } = load(
    "modules/fleet-partner/supply-submission.repository.js",
  );
  const { DriverOnboardingDeliveryService } = load(
    "modules/driver-onboarding/driver-onboarding-delivery.service.js",
  );
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ["error", "warn"],
  });
  const actions = {
    submit: (changes) =>
      app
        .get(SupplySubmissionRepository, { strict: false })
        .persistChanges(changes),
    deliver: () =>
      app.get(DriverOnboardingDeliveryService, { strict: false }).drain(),
  };
  process.on("message", async ({ id, action, payload }) => {
    try {
      process.send({ id, result: (await actions[action](payload)) ?? null });
    } catch (error) {
      process.send({ id, error: String(error?.message ?? error) });
    }
  });
  process.on("disconnect", () => process.exit(0));
  process.send({ ready: true });
}
async function startWorker() {
  const child = fork(SELF, ["worker"]);
  const waiting = new Map();
  let last = 0;
  await new Promise((resolve, reject) => {
    child.on("message", ({ ready, id, result, error }) => {
      if (ready) return resolve();
      const { done, failed } = waiting.get(id);
      waiting.delete(id);
      return error ? failed(new Error(error)) : done(result);
    });
    child.on("exit", (code) => {
      const error = new Error(`the API's second process ended (${code})`);
      reject(error);
      for (const { failed } of waiting.values()) failed(error);
    });
  });
  return (action, payload) =>
    new Promise((done, failed) => {
      last += 1;
      waiting.set(last, { done, failed });
      child.send({ id: last, action, payload });
    });
}

/* --------------------------------------------------------------------- CLI */

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
async function serve(env) {
  const { hostname } = new URL(env.DATABASE_URL);
  if (!["127.0.0.1", "localhost"].includes(hostname))
    throw new Error("the database is not on this machine");
  const pem = (user) => ({
    cert: readFileSync(path.join(env.DRIVER_ACTIVATION_TLS, `${user}.pem`)),
    key: readFileSync(path.join(env.DRIVER_ACTIVATION_TLS, `${user}.key`)),
  });
  const { Pool } = createRequire(path.join(API_DIRECTORY, "package.json"))(
    "pg",
  );
  const pictures = path.join(env.DRIVER_ACTIVATION_OUT, "screens");
  mkdirSync(pictures, { recursive: true });
  let service;
  // They wait for messages from the start: the worker needs a moment.
  await listen(
    net.createServer((socket) =>
      receiveMail(socket, (to, text) => service.deliver("email", to, text)),
    ),
    Number(env.MAILPIT_SMTP_PORT),
  );
  await listen(
    https.createServer(pem("sms-server"), (request, response) =>
      receiveSms(request, response, (to, text) =>
        service.deliver("sms", to, text),
      ),
    ),
    Number(new URL(env.MITAKE_API_URL).port),
  );
  service = createLocalService({
    apiPort: Number(env.API_PORT),
    database: new Pool({ connectionString: env.DATABASE_URL }),
    worker: await startWorker(),
    phone: createPhone({ apk: env.DRIVER_ACTIVATION_APK }),
    keepSecret: (value) =>
      appendFileSync(env.DRIVER_ACTIVATION_SECRETS, `${value}\n`, {
        mode: 0o600,
      }),
    keepPicture: (name, picture) =>
      writeFileSync(path.join(pictures, name), picture),
  });
  const certificates = {
    app: createSecureContext(pem("app-server")),
    browser: createSecureContext(pem("browser-server")),
  };
  await listen(
    https.createServer(
      {
        ...pem("app-server"),
        SNICallback: (_name, done) =>
          done(null, certificates[service.audience()]),
      },
      service.handlePublic,
    ),
    Number(env.DRIVER_ACTIVATION_TLS_PORT),
  );
  await listen(
    http.createServer(service.handleControl),
    Number(env.DRIVER_ACTIVATION_CONTROL_PORT),
  );
  console.log("local service is ready");
}

const readLines = (file) =>
  readFileSync(file, "utf8").split("\n").filter(Boolean);
function writeReceipt([privateDir]) {
  const inside = (name) => path.join(privateDir, name);
  const json = (name) => JSON.parse(readFileSync(inside(name), "utf8"));
  const receipt = buildReceipt({
    build: json("build.json"),
    prepared: json("prepared.json"),
    screens: Object.fromEntries(
      readLines(inside("screen-results.tsv")).map((line) => line.split("\t")),
    ),
    events: json("events.json"),
  });
  writeFileSync(
    inside("receipt.json"),
    `${JSON.stringify(receipt, null, 2)}\n`,
  );
  for (const {
    scenario,
    passed,
    screen,
    records,
    problems,
  } of receipt.scenarios)
    console.log(
      `${passed ? "PASS" : "FAIL"} ${scenario} (screen ${screen}, records ${records})${problems.map((problem) => `\n     ${problem}`).join("")}`,
    );
  for (const request of receipt.requestsToOtherAddresses)
    console.log(`FAIL a request to another address: ${request}`);
  if (!receipt.passed) process.exitCode = 1;
}
function publishAll([privateDir, publicDir, secretsFile]) {
  const refused = publish(privateDir, publicDir, readLines(secretsFile));
  for (const file of refused)
    console.error(`${file} holds a secret and was not published`);
  if (refused.length > 0) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "serve") await serve(process.env);
  else if (command === "worker") await runWorker();
  else if (command === "receipt") writeReceipt(rest);
  else if (command === "publish") publishAll(rest);
  else if (command === "hosts")
    console.log([HOST, ...REFUSED_HOSTS].join("\n"));
  else if (command === "scenarios")
    console.log(Object.keys(SCENARIOS).join("\n"));
  else {
    console.error(
      "usage: local-service.mjs serve|receipt|publish|hosts|scenarios",
    );
    process.exitCode = 2;
  }
}
