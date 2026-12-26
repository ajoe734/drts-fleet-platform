/**
 * DEV-FIX-C44A0D9C156A3803: signing in with an activation link or code has to
 * end on the workspace, and a refused link has to keep its message.
 *
 * Every screen, the root layout and expo-router are the real ones. They are
 * bundled once and started in a fresh jsdom window per launch, so each test
 * begins like a new app process. Only what lies outside the app is replaced:
 * the phone (which platform it is and how it hands over links), native modules
 * without a web version, and the API. Status codes and error codes are those
 * the real API returned in emulator run 51755768208.
 */
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Script } from "node:vm";

import { JSDOM, VirtualConsole } from "jsdom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const appRoot = path.resolve(__dirname, "../..");
const packagesRoot = path.resolve(appRoot, "../../packages");
const requireFromApp = createRequire(path.join(appRoot, "package.json"));

type PluginBuild = {
  onResolve(
    options: { filter: RegExp },
    callback: (args: {
      path: string;
      resolveDir: string;
      kind: string;
    }) => unknown,
  ): void;
  onLoad(
    options: { filter: RegExp; namespace: string },
    callback: (args: { path: string }) => {
      contents: string;
      resolveDir: string;
    },
  ): void;
  resolve(
    specifier: string,
    options: { resolveDir: string; kind: string },
  ): Promise<unknown>;
};
type Esbuild = {
  build(options: Record<string, unknown>): Promise<{
    outputFiles: Array<{ text: string }>;
  }>;
};

// esbuild is not a dependency of its own here; tsx brings it.
const esbuild = createRequire(requireFromApp.resolve("tsx/package.json"))(
  "esbuild",
) as Esbuild;

const phoneModules: Record<string, string> = {
  "react-native": `
    const web = require(${JSON.stringify(requireFromApp.resolve("react-native-web"))});
    const { os, alert, linking } = globalThis.phone;
    module.exports = {
      ...web,
      Alert: { alert },
      Linking: linking,
      Platform: {
        ...web.Platform,
        OS: os,
        select: (choices) => choices[os] ?? choices.native ?? choices.default,
      },
    };`,
  "./ExpoLinking": `
    exports.__esModule = true;
    exports.default = { getLinkingURL: () => globalThis.phone.link };`,
  "react-native-reanimated": "module.exports = {};",
  "react-native-maps": "module.exports = {};",
  "expo-task-manager": `
    module.exports = {
      defineTask() {},
      isTaskDefined: () => true,
      isTaskRegisteredAsync: async () => false,
      unregisterTaskAsync: async () => undefined,
    };`,
  "expo-sqlite": `
    const db = {
      execAsync: async () => undefined,
      runAsync: async () => ({ changes: 0 }),
      getFirstAsync: async () => null,
      getAllAsync: async () => [],
      withTransactionAsync: async (run) => run(),
      withExclusiveTransactionAsync: async (run) => run(db),
    };
    module.exports = { openDatabaseAsync: async () => db };`,
  "@react-native-firebase/app": "module.exports = { getApps: () => [] };",
  "@react-native-firebase/messaging": "module.exports = {};",
};

async function bundleDriverApp(): Promise<Script> {
  const routes = readdirSync(path.join(appRoot, "app")).filter((file) =>
    file.endsWith(".tsx"),
  );
  const result = await esbuild.build({
    stdin: {
      resolveDir: appRoot,
      loader: "tsx",
      contents: `
        import { createElement } from "react";
        import { createRoot } from "react-dom/client";
        import { ExpoRoot } from "expo-router/build/ExpoRoot";
        import { store } from "expo-router/build/global-state/router-store";
        ${routes.map((file, index) => `import * as route${index} from "./app/${file}";`).join("\n")}
        const routes = { ${routes.map((file, index) => `"./${file}": route${index}`).join(", ")} };
        const context = Object.assign((id) => routes[id], {
          keys: () => Object.keys(routes),
          resolve: (id) => id,
          id: "app",
        });
        globalThis.phone.currentPath = () => store.getRouteInfo().pathname;
        createRoot(document.getElementById("root")).render(
          createElement(ExpoRoot, { context }),
        );`,
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    minify: true,
    logLevel: "error",
    mainFields: ["browser", "module", "main"],
    conditions: ["browser", "require", "default"],
    resolveExtensions: [
      ".web.tsx",
      ".web.ts",
      ".web.js",
      ".tsx",
      ".ts",
      ".jsx",
      ".js",
      ".mjs",
      ".json",
    ],
    loader: { ".js": "jsx", ".ttf": "dataurl", ".png": "dataurl" },
    define: {
      __DEV__: "false",
      global: "globalThis",
      "process.env.NODE_ENV": '"production"',
      "process.env.EXPO_BASE_URL": '""',
    },
    banner: { js: "globalThis.process ??= { env: {} };" },
    plugins: [
      {
        name: "driver-app-on-a-phone",
        setup(build: PluginBuild) {
          build.onResolve({ filter: /.*/ }, (args) =>
            args.path in phoneModules
              ? { path: args.path, namespace: "phone" }
              : undefined,
          );
          build.onLoad({ filter: /.*/, namespace: "phone" }, (args) => ({
            contents: phoneModules[args.path]!,
            resolveDir: appRoot,
          }));
          // The two files that receive links have a web version; a phone uses
          // the other one.
          build.onResolve({ filter: /\/(useLinking|RNLinking)$/ }, (args) => {
            const file = args.path.endsWith("RNLinking")
              ? "RNLinking.js"
              : "useLinking.native.js";
            return /(expo-router|expo-linking)\/build/.test(args.resolveDir)
              ? {
                  path: path.join(
                    args.resolveDir,
                    path.dirname(args.path),
                    file,
                  ),
                }
              : undefined;
          });
          build.onResolve({ filter: /^@\// }, (args) =>
            build.resolve(`./${args.path.slice(2)}`, {
              resolveDir: appRoot,
              kind: args.kind,
            }),
          );
          build.onResolve(
            { filter: /^@drts\/(contracts|ui-tokens|api-client)$/ },
            (args) => ({
              path: path.join(packagesRoot, args.path.slice(6), "src/index.ts"),
            }),
          );
        },
      },
    ],
  });
  return new Script(result.outputFiles[0]!.text, { filename: "driver-app.js" });
}

const TOKEN = "A".repeat(43);
const ACTIVATION_LINK = `https://api.smarttransport.tw/driver-activate#token=${TOKEN}`;
const SESSION = {
  accessToken: "access-token",
  refreshToken: "refresh-token",
  tokenType: "Bearer",
  expiresIn: "15m",
  refreshExpiresIn: "30d",
  driverId: "drv_1",
  deviceId: "device-1",
  bindingId: "binding-1",
  issuedAt: "2026-12-25T08:00:00.000Z",
  identity: {
    actorId: "drv_1",
    actorType: "driver",
    realm: "driver",
    scopes: [],
    roles: [],
  },
};

type Answer = { status: number; code?: string; data?: unknown };
type Answers = Record<string, Answer>;

const REGISTER = "POST /api/auth/driver/device/register";
const IDENTITY = "GET /api/identity/context";

const DEFAULT_ANSWERS: Answers = {
  [REGISTER]: { status: 201, data: SESSION },
  [IDENTITY]: { status: 200, data: SESSION.identity },
  "GET /api/platform-presence": {
    status: 200,
    data: { presences: [], adapterStatuses: [], bindablePlatforms: [] },
  },
};

let driverApp: Script;
const running: JSDOM[] = [];

function launch(
  options: {
    os?: "android" | "ios";
    link?: string;
    signedIn?: boolean;
    answers?: Answers;
  } = {},
) {
  const os = options.os ?? "android";
  const link = options.link ?? null;
  const answers: Answers = { ...DEFAULT_ANSWERS, ...options.answers };
  const calls: string[] = [];
  const crashes: string[] = [];
  const linkListeners = new Set<(event: { url: string }) => void>();

  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => crashes.push(String(error)));
  virtualConsole.on("error", (...args) =>
    crashes.push(args.map(String).join(" ")),
  );
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: "https://driver-app.test/",
    pretendToBeVisual: true,
    runScripts: "outside-only",
    virtualConsole,
  });
  running.push(dom);
  const { window } = dom;
  // jsdom cannot lay out glyphs. Supply the browser font-load result so the
  // icon loader does not poll for glyph width while testing navigation.
  Object.defineProperty(window.document, "fonts", {
    value: { load: async (family: string) => [{ family }] },
  });
  if (options.signedIn) {
    window.sessionStorage.setItem(
      "drts.driver.session",
      JSON.stringify(SESSION),
    );
  }

  let alertButtons: Array<{ text: string; onPress?: () => void }> = [];
  const phone = {
    os,
    link,
    alert: (_title: string, _message: string, buttons: typeof alertButtons) => {
      alertButtons = buttons;
    },
    linking: {
      // Android answers later, iOS (expo-linking, above) at once.
      getInitialURL: async () => link,
      addEventListener: (
        _type: string,
        listener: (event: { url: string }) => void,
      ) => {
        linkListeners.add(listener);
        return { remove: () => linkListeners.delete(listener) };
      },
      canOpenURL: async () => true,
      openURL: async () => undefined,
      openSettings: async () => undefined,
    },
    currentPath: () => "",
  };
  Object.assign(window, {
    phone,
    Headers,
    Response,
    fetch: async (input: string | URL, init?: { method?: string }) => {
      const route = `${init?.method ?? "GET"} ${new URL(String(input)).pathname}`;
      // Only platform staff may read feature flags: a driver always gets 403.
      const answer = route.startsWith("GET /api/admin/flags")
        ? { status: 403, code: "FORBIDDEN" }
        : (answers[route] ?? { status: 200, data: { items: [] } });
      calls.push(`${route} ${answer.status}`);
      const body = answer.code
        ? { error: { code: answer.code, message: "no", retryable: false } }
        : {
            data: answer.data,
            meta: { requestId: "r", timestamp: "2026-12-25T08:00:00.000Z" },
          };
      return new Response(JSON.stringify(body), {
        status: answer.status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  driverApp.runInContext(dom.getInternalVMContext());

  /** Everything on the current screen: the navigator keeps others, hidden. */
  const shown = (from: HTMLElement = window.document.body): HTMLElement[] =>
    from.style.display === "none"
      ? []
      : [
          from,
          ...([...from.children] as HTMLElement[]).flatMap((child) =>
            shown(child),
          ),
        ];

  return {
    calls,
    crashes,
    answers,
    path: () => phone.currentPath(),
    text: () =>
      shown()
        .filter((element) => element.childElementCount === 0)
        .map((element) => element.textContent)
        .join("\n"),
    openLink: (url: string) => {
      for (const listener of linkListeners) listener({ url });
    },
    press: (label: string) => {
      const target = shown().find(
        (element) =>
          element.dataset.testid === label ||
          (element.getAttribute("role") === "button" &&
            [element.getAttribute("aria-label"), element.textContent].includes(
              label,
            )),
      );
      if (!target) throw new Error(`Nothing to press: ${label}`);
      target.click();
    },
    pressInAlert: (label: string) => {
      const button = alertButtons.find((candidate) => candidate.text === label);
      if (!button?.onPress) throw new Error(`Not in an alert: ${label}`);
      button.onPress();
    },
    type: (label: string, value: string) => {
      const field = shown().find(
        (element) =>
          element.tagName === "INPUT" &&
          element.getAttribute("aria-label") === label,
      );
      if (!field) throw new Error(`No field: ${label}`);
      Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(field, value);
      field.dispatchEvent(new window.Event("input", { bubbles: true }));
    },
  };
}

type DriverApp = ReturnType<typeof launch>;

const WORKSPACE = "建議動作";
const REGISTRATION_FORM = "登記手機號碼";
const WORK_SHORTCUTS = "工作捷徑";
const UNSTABLE = "連線不穩，部分功能暫時無法使用";
const REFUSED =
  "無法驗證裝置。手動註冊請核對車隊登記手機和最新的六位數註冊碼。啟用連結或註冊碼若已過期或使用過，請聯絡車隊。";
const SUSPENDED = "此司機帳號已被停權，暫時無法登入系統。";

/** Waits for the text, then until the app does nothing more on its own. */
async function waitForScreen(app: DriverApp, text: string) {
  await vi.waitFor(() => expect(app.text()).toContain(text), {
    timeout: 4_000,
    interval: 25,
  });
  let before = "";
  await vi.waitFor(
    () => {
      const now = `${app.path()} ${app.calls.length} ${app.text()}`;
      const same = now === before;
      before = now;
      expect(same).toBe(true);
    },
    { timeout: 4_000, interval: 100 },
  );
  expect(app.text()).toContain(text);
}

function signInWithCode(app: DriverApp) {
  app.type("登記手機號碼", "0900000000");
  app.type("裝置註冊碼", "012345");
  app.press("註冊此裝置");
}

async function logOut(app: DriverApp) {
  app.press("driver-tab-settings");
  await waitForScreen(app, "登出並撤銷裝置");
  app.press("登出並撤銷裝置");
  await vi.waitFor(() => app.pressInAlert("登出"));
}

vi.setConfig({ testTimeout: 20_000 });

beforeAll(async () => {
  driverApp = await bundleDriverApp();
}, 60_000);

afterEach(() => {
  for (const dom of running.splice(0)) dom.window.close();
});

describe.each(["android", "ios"] as const)(
  "starting the %s app from an activation link",
  (os) => {
    it.each([
      ["already used or expired", "DRIVER_REGISTRATION_INVALID", REFUSED],
      ["of a suspended driver", "DRIVER_AUTH_SUSPENDED", SUSPENDED],
    ])("keeps the refusal of a link %s on screen", async (_, code, message) => {
      const app = launch({
        os,
        link: ACTIVATION_LINK,
        answers: { [REGISTER]: { status: 403, code } },
      });

      await waitForScreen(app, message);

      expect(app.path()).toBe("/driver-activate");
      expect(app.text()).not.toContain(REGISTRATION_FORM);
      app.press("手動輸入註冊碼");
      await waitForScreen(app, REGISTRATION_FORM);
      expect(app.path()).toBe("/onboarding");
    });

    it("opens the workspace when the link is accepted", async () => {
      const app = launch({ os, link: ACTIVATION_LINK });

      await waitForScreen(app, WORKSPACE);

      expect(app.path()).toBe("/");
      expect(app.calls.filter((call) => call.startsWith(REGISTER))).toEqual([
        `${REGISTER} 201`,
      ]);
    });
  },
);

describe("signing in while the app is open", () => {
  it("opens the workspace after an activation link", async () => {
    const app = launch();
    await waitForScreen(app, REGISTRATION_FORM);

    app.openLink(ACTIVATION_LINK);

    await waitForScreen(app, WORKSPACE);
    expect(app.path()).toBe("/");
  });

  it("opens the workspace after a six-digit code", async () => {
    const app = launch();
    await waitForScreen(app, REGISTRATION_FORM);

    signInWithCode(app);

    await waitForScreen(app, WORKSPACE);
    expect(app.path()).toBe("/");
  });

  it("stays on the form with the reason when the code is refused", async () => {
    const app = launch({
      answers: {
        [REGISTER]: { status: 403, code: "DRIVER_REGISTRATION_INVALID" },
      },
    });
    await waitForScreen(app, REGISTRATION_FORM);

    signInWithCode(app);

    await waitForScreen(app, REFUSED);
    expect(app.path()).toBe("/onboarding");
    expect(app.text()).toContain(REGISTRATION_FORM);
  });

  it("asks for a new sign-in after logout and opens the workspace again", async () => {
    const app = launch();
    await waitForScreen(app, REGISTRATION_FORM);
    signInWithCode(app);
    await waitForScreen(app, WORKSPACE);
    app.press("driver-tab-jobs");
    await waitForScreen(app, "目前沒有任務");

    await logOut(app);

    await waitForScreen(app, REGISTRATION_FORM);
    expect(app.path()).toBe("/onboarding");
    app.press("driver-tab-workbench");
    await waitForScreen(app, REGISTRATION_FORM);
    expect(app.path()).toBe("/onboarding");

    app.openLink(ACTIVATION_LINK);
    await waitForScreen(app, WORKSPACE);
    expect(app.path()).toBe("/");
    app.press("driver-tab-jobs");
    await waitForScreen(app, "目前沒有任務");
    expect(app.path()).toBe("/jobs");
  });
});

describe("a signed-in driver on the registration page", () => {
  const onboarding = { signedIn: true, link: "drts-driver:///onboarding" };

  it("is not told the connection is unstable because of feature flags", async () => {
    const app = launch(onboarding);

    await waitForScreen(app, WORK_SHORTCUTS);

    expect(app.path()).toBe("/onboarding");
    expect(app.text()).not.toContain(UNSTABLE);
    expect(app.calls).not.toContain("GET /api/admin/flags 403");
  });

  it("is told when the identity cannot be read, and can retry", async () => {
    const app = launch({
      ...onboarding,
      answers: { [IDENTITY]: { status: 503, code: "UNAVAILABLE" } },
    });

    await waitForScreen(app, UNSTABLE);
    expect(app.text()).toContain("目前無法確認您的司機身份。");
    expect(app.text()).toContain("重新確認身份");

    app.answers[IDENTITY] = DEFAULT_ANSWERS[IDENTITY]!;
    app.press("重新連線");
    await waitForScreen(app, WORK_SHORTCUTS);
    expect(app.text()).not.toContain(UNSTABLE);
  });
});

describe("without a valid sign-in", () => {
  it.each([
    ["android", "/jobs"],
    ["ios", "/jobs"],
    ["android", "/"],
    ["android", "/settings"],
  ] as const)("%s cannot open %s", async (os, page) => {
    const app = launch({ os, link: `drts-driver://${page}` });

    await waitForScreen(app, REGISTRATION_FORM);

    expect(app.path()).toBe("/onboarding");
    expect(app.calls).toEqual([]);
  });

  it("returns to registration when the session has ended", async () => {
    const app = launch({ signedIn: true });
    await waitForScreen(app, WORKSPACE);

    app.answers["GET /api/driver/task-views"] = {
      status: 401,
      code: "JWT_INVALID",
    };
    app.answers["POST /api/auth/driver/device/refresh"] = {
      status: 401,
      code: "DRIVER_DEVICE_SESSION_INVALID",
    };
    app.press("driver-tab-jobs");

    await waitForScreen(app, REGISTRATION_FORM);
    expect(app.path()).toBe("/onboarding");
  });
});
