import {
  execFileSync,
  type ExecFileSyncOptionsWithStringEncoding,
} from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  translationKeysForCase,
  translationSourceAt,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/inventory";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const { execFileSync: realExecFileSync } =
  await vi.importActual<typeof import("node:child_process")>(
    "node:child_process",
  );

const head = realExecFileSync("git", ["rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();

function mockGitShow(overrides: Record<string, string | Error>) {
  vi.mocked(execFileSync).mockImplementation(((
    command: string,
    args: string[],
    options: ExecFileSyncOptionsWithStringEncoding,
  ) => {
    if (command === "git" && args[0] === "show" && args[1]) {
      if (Object.hasOwn(overrides, args[1])) {
        const entry = overrides[args[1]!]!;
        if (entry instanceof Error) throw entry;
        return entry;
      }
    }
    return realExecFileSync(command, args, options);
  }) as typeof execFileSync);
}

afterEach(() => {
  vi.mocked(execFileSync).mockImplementation(realExecFileSync);
});

const catalogPath = `${head}:apps/passenger-app-web/lib/translations.ts`;
const layoutPath = `${head}:apps/passenger-app-web/app/layout.tsx`;
const authPath = `${head}:apps/passenger-app-web/lib/auth/translations.ts`;
/** The site as it was before it had a shared catalog: one language, fixed in the layout. */
const beforeCatalog = {
  [catalogPath]: new Error("missing catalog"),
  [layoutPath]: '<html lang="zh-TW"><body>{children}</body></html>\n',
  [authPath]: 'const zhTW = { login: "登入" };\n',
};

describe("SR-LIVE-GLOBAL-UX-20261007-DEV-6: passenger-app-web translationSourceAt", () => {
  it("reads both languages from the site's own catalog at current HEAD", () => {
    const source = translationSourceAt(head, "passenger-app-web");
    expect(source).toMatchObject({
      app: "passenger-app-web",
      kind: "dictionary",
      source: "apps/passenger-app-web/lib/translations.ts",
      locales: ["zh-TW", "en-US"],
    });
    expect(source.keys).toEqual(
      expect.arrayContaining(["auth.login", "booking.confirm"]),
    );
    expect(translationKeysForCase(source, "zh-TW")).toEqual(source.keys);
    expect(translationKeysForCase(source, "en-US")).toEqual(source.keys);
  });

  it("reports zh-TW inline-locale and explicit missing en-US reason without a catalog", () => {
    mockGitShow(beforeCatalog);
    const source = translationSourceAt(head, "passenger-app-web");
    expect(source).toEqual({
      app: "passenger-app-web",
      kind: "inline-locale",
      source: "apps/passenger-app-web/app/layout.tsx",
      locales: ["zh-TW"],
      keys: [],
      unsupportedLocaleReason: "passenger-en-us-translation-source-missing",
    });
    expect(translationKeysForCase(source, "zh-TW")).toEqual([]);
    expect(() => translationKeysForCase(source, "en-US")).toThrow(
      "passenger-en-us-translation-source-missing",
    );
  });

  it("prefers apps/passenger-app-web/lib/translations.ts once a real dictionary exists", () => {
    mockGitShow({
      [catalogPath]:
        'const zh = { "passenger.login.title": "登入智行叫車" };\nconst en = { "passenger.login.title": "Sign in" };\nexport const translations = { zh, en } as const;\n',
    });
    const source = translationSourceAt(head, "passenger-app-web");
    expect(source).toEqual({
      app: "passenger-app-web",
      kind: "dictionary",
      source: "apps/passenger-app-web/lib/translations.ts",
      locales: ["zh-TW", "en-US"],
      keys: ["passenger.login.title"],
    });
    expect(translationKeysForCase(source, "zh-TW")).toEqual([
      "passenger.login.title",
    ]);
    expect(translationKeysForCase(source, "en-US")).toEqual([
      "passenger.login.title",
    ]);
  });

  it("rejects an empty top-level dictionary instead of passing vacuously", () => {
    mockGitShow({
      [catalogPath]:
        "export const translations = { zh: {}, en: {} } as const;\n",
    });
    const source = translationSourceAt(head, "passenger-app-web");
    expect(source).toEqual({
      app: "passenger-app-web",
      kind: "unsupported",
      source: "apps/passenger-app-web/lib/translations.ts",
      locales: [],
      keys: [],
      reason: "translation-dictionary-empty",
    });
    expect(() => translationKeysForCase(source, "zh-TW")).toThrow(
      "translation-dictionary-empty",
    );
    expect(() => translationKeysForCase(source, "en-US")).toThrow(
      "translation-dictionary-empty",
    );
  });

  it.each([
    [
      "missing app/layout.tsx",
      {
        [layoutPath]: new Error("missing layout"),
      },
    ],
    [
      "missing lib/auth/translations.ts",
      {
        [authPath]: new Error("missing auth translations"),
      },
    ],
    [
      "non-zh html lang",
      {
        [layoutPath]: '<html lang="en"><body>{children}</body></html>\n',
      },
    ],
    [
      "auth translations declares en locale without top-level dictionary",
      {
        [authPath]:
          'const zhTW = { login: "登入" };\nconst enUS = { login: "Login" };\n',
      },
    ],
  ])("fails closed without a catalog when %s", (_label, overrides) => {
    mockGitShow({ ...beforeCatalog, ...overrides });
    const source = translationSourceAt(head, "passenger-app-web");
    expect(source).toEqual({
      app: "passenger-app-web",
      kind: "unsupported",
      source: "apps/passenger-app-web/lib/translations.ts",
      locales: [],
      keys: [],
      reason: "translation-source-adapter-missing",
    });
    expect(() => translationKeysForCase(source, "zh-TW")).toThrow(
      "translation-source-adapter-missing",
    );
    expect(() => translationKeysForCase(source, "en-US")).toThrow(
      "translation-source-adapter-missing",
    );
  });
});
