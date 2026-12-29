import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MIGRATION_MAX_BUFFER_BYTES,
  runIsolatedMigrationCommand,
} from "./migration-process";

const SYNTHETIC_MARKER = "synthetic-output-never-log";
const SYNTHETIC_URL = "postgresql://synthetic@127.0.0.1/voice_audio_fixture";
const MINIMAL_ENV = { PATH: "/usr/bin:/bin" };

function isPidAlive(pid: number): boolean {
  return existsSync(`/proc/${pid}`);
}

function isGroupGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      return true;
    }
    throw error;
  }
}

function readPids(filePath: string): number[] {
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return [];
  return raw.split(/\s+/).map((entry) => {
    const pid = Number(entry);
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
    return pid;
  });
}

function readTickCount(filePath: string): number {
  if (!existsSync(filePath)) return 0;
  const raw = readFileSync(filePath, "utf8").trim();
  return raw ? raw.split(/\s+/).length : 0;
}

function expectRedactedError(error: unknown): void {
  expect(error).toBeInstanceOf(Error);
  const err = error as Error & { cause?: unknown };
  expect(err.message).toBe("Migration process failed");
  expect(err.stack ?? "").not.toContain(SYNTHETIC_MARKER);
  expect(err.stack ?? "").not.toContain(SYNTHETIC_URL);
  expect(err.cause).toBeUndefined();
}

function expectSentinelAlive(peer: ChildProcess): void {
  expect(peer.pid).toBeGreaterThan(1);
  expect(peer.exitCode).toBeNull();
  expect(peer.signalCode).toBeNull();
  expect(isPidAlive(peer.pid!)).toBe(true);
}

describe.skipIf(process.platform === "win32")(
  "runIsolatedMigrationCommand (offline process group isolation)",
  () => {
    let dir: string;
    let peer: ChildProcess;
    let peerDone: Promise<unknown[]>;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "voice-migration-proc-"));
      writeFileSync(join(dir, "pids"), "");
      writeFileSync(join(dir, "ticks"), "");
      peer = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
      peerDone = once(peer, "close");
    });

    afterEach(async () => {
      try {
        if (peer.exitCode === null && peer.signalCode === null) {
          peer.kill("SIGTERM");
        }
        await peerDone;
        expect(peer.pid).toBeGreaterThan(1);
        expect(isPidAlive(peer.pid!)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    function writeFixtureScript(body: string, subtree = ""): string {
      const scriptPath = join(dir, "fixture.sh");
      writeFileSync(
        scriptPath,
        `#!/bin/bash
printf '%s\\n' "$BASHPID" >>pids
read -r _ _ _ _ group _ </proc/self/stat
printf '%s' "$group" >group
printf '%s' "${SYNTHETIC_MARKER}"
printf '%s' "$DATABASE_URL" >&2
${subtree}
${body}
`,
        { mode: 0o700 },
      );
      return scriptPath;
    }

    function lingeringSubtree(retry = false): string {
      const body = retry
        ? `
  for i in $(seq 1 20); do
    printf '1\\n' >>ticks
    sleep 0.1 &
    wait "$!"
  done
`
        : `
  sleep 10 &
  printf '%s\\n' "$!" >>pids
  wait "$!"
`;
      return `
rm -f ready
(
  trap '' TERM
  printf '%s\\n' "$BASHPID" >>pids
  : > ready
  ${body}
) </dev/null >/dev/null 2>&1 &
while [[ ! -e ready ]]; do sleep 0.005; done
`;
    }

    it("cleans up normal completion with and without a TERM-ignoring redirected descendant", async () => {
      for (const orphan of [false, true]) {
        writeFileSync(join(dir, "pids"), "");
        const script = writeFixtureScript(
          "exit 0",
          orphan ? lingeringSubtree(false) : "",
        );
        await runIsolatedMigrationCommand({
          command: "bash",
          args: [script],
          cwd: dir,
          env: { ...MINIMAL_ENV, DATABASE_URL: SYNTHETIC_URL },
          timeoutMs: 5_000,
          maxBufferBytes: MIGRATION_MAX_BUFFER_BYTES,
        });
        const pids = readPids(join(dir, "pids"));
        expect(pids.length).toBe(orphan ? 3 : 1);
        expect(pids.filter(isPidAlive)).toEqual([]);
        const group = Number(readFileSync(join(dir, "group"), "utf8").trim());
        expect(isGroupGone(group)).toBe(true);
        expectSentinelAlive(peer);
      }
    });

    it("cleans up non-zero exit with and without a TERM-ignoring redirected descendant", async () => {
      for (const [orphan, code] of [
        [false, 17],
        [true, 21],
      ] as const) {
        writeFileSync(join(dir, "pids"), "");
        const script = writeFixtureScript(
          `exit ${code}`,
          orphan ? lingeringSubtree(false) : "",
        );
        let caught: unknown;
        try {
          await runIsolatedMigrationCommand({
            command: "bash",
            args: [script],
            cwd: dir,
            env: { ...MINIMAL_ENV, DATABASE_URL: SYNTHETIC_URL },
            timeoutMs: 5_000,
            maxBufferBytes: MIGRATION_MAX_BUFFER_BYTES,
          });
        } catch (error) {
          caught = error;
        }
        expectRedactedError(caught);
        const pids = readPids(join(dir, "pids"));
        expect(pids.length).toBe(orphan ? 3 : 1);
        expect(pids.filter(isPidAlive)).toEqual([]);
        const group = Number(readFileSync(join(dir, "group"), "utf8").trim());
        expect(isGroupGone(group)).toBe(true);
        expectSentinelAlive(peer);
      }
    });

    it("stops retrying bash descendants on timeout for direct and TERM-ignoring redirected subtrees", async () => {
      for (const orphan of [false, true]) {
        writeFileSync(join(dir, "pids"), "");
        writeFileSync(join(dir, "ticks"), "");
        const body = orphan
          ? 'sleep 10 & wait "$!"'
          : `
for i in $(seq 1 20); do
  printf '1\\n' >>ticks
  sleep 0.1 &
  wait "$!"
done
`;
        const script = writeFixtureScript(
          body,
          orphan ? lingeringSubtree(true) : "",
        );
        const start = performance.now();
        let caught: unknown;
        try {
          await runIsolatedMigrationCommand({
            command: "bash",
            args: [script],
            cwd: dir,
            env: { ...MINIMAL_ENV, DATABASE_URL: SYNTHETIC_URL },
            timeoutMs: 400,
            maxBufferBytes: MIGRATION_MAX_BUFFER_BYTES,
          });
        } catch (error) {
          caught = error;
        }
        const elapsedMs = performance.now() - start;
        expectRedactedError(caught);
        expect(elapsedMs).toBeGreaterThanOrEqual(390);
        expect(elapsedMs).toBeLessThan(2_000);

        const pids = readPids(join(dir, "pids"));
        expect(pids.length).toBe(orphan ? 2 : 1);
        expect(pids.filter(isPidAlive)).toEqual([]);
        const group = Number(readFileSync(join(dir, "group"), "utf8").trim());
        expect(isGroupGone(group)).toBe(true);

        const ticksAtReturn = readTickCount(join(dir, "ticks"));
        await delay(300);
        expect(readTickCount(join(dir, "ticks"))).toBe(ticksAtReturn);
        expectSentinelAlive(peer);
      }
    });

    it("rejects stdout and stderr overflow with lingering descendants and accepts exact limit", async () => {
      // Exact limit succeeds on stdout.
      const limit = 64 * 1024;
      const exactScript = join(dir, "exact.sh");
      writeFileSync(exactScript, `#!/bin/bash\nhead -c ${limit} /dev/zero\n`, {
        mode: 0o700,
      });
      await runIsolatedMigrationCommand({
        command: "bash",
        args: [exactScript],
        cwd: dir,
        env: MINIMAL_ENV,
        timeoutMs: 5_000,
        maxBufferBytes: limit,
      });
      expectSentinelAlive(peer);

      for (const target of ["stdout", "stderr"] as const) {
        writeFileSync(join(dir, "pids"), "");
        const redirect = target === "stderr" ? " >&2" : "";
        const script = writeFixtureScript(
          `head -c ${limit + 1} /dev/zero${redirect}`,
          lingeringSubtree(false),
        );
        let caught: unknown;
        const start = performance.now();
        try {
          await runIsolatedMigrationCommand({
            command: "bash",
            args: [script],
            cwd: dir,
            env: { ...MINIMAL_ENV, DATABASE_URL: SYNTHETIC_URL },
            timeoutMs: 5_000,
            maxBufferBytes: limit,
          });
        } catch (error) {
          caught = error;
        }
        expectRedactedError(caught);
        expect(performance.now() - start).toBeLessThan(2_000);
        const pids = readPids(join(dir, "pids"));
        expect(pids.length).toBe(3);
        expect(pids.filter(isPidAlive)).toEqual([]);
        const group = Number(readFileSync(join(dir, "group"), "utf8").trim());
        expect(isGroupGone(group)).toBe(true);
        expectSentinelAlive(peer);
      }
    });

    it("rejects immediately on startup error for missing shell and missing command", async () => {
      // Missing shell triggers child `error` event (ENOENT) — must not hang until timeout.
      const start = performance.now();
      let shellError: unknown;
      try {
        await runIsolatedMigrationCommand({
          command: "bash",
          args: ["-c", "exit 0"],
          cwd: dir,
          env: MINIMAL_ENV,
          shell: join(dir, "does-not-exist-shell"),
          timeoutMs: 10_000,
          maxBufferBytes: MIGRATION_MAX_BUFFER_BYTES,
        });
      } catch (error) {
        shellError = error;
      }
      expectRedactedError(shellError);
      expect(performance.now() - start).toBeLessThan(1_000);
      expectSentinelAlive(peer);

      // Missing command inside supervisor exits 127 and cleans up its group.
      let commandError: unknown;
      try {
        await runIsolatedMigrationCommand({
          command: join(dir, "does-not-exist-cmd"),
          args: [],
          cwd: dir,
          env: MINIMAL_ENV,
          timeoutMs: 5_000,
          maxBufferBytes: MIGRATION_MAX_BUFFER_BYTES,
        });
      } catch (error) {
        commandError = error;
      }
      expectRedactedError(commandError);
      expectSentinelAlive(peer);
    });

    it("closes fd 3 to the child so it cannot spoof exit status 0", async () => {
      writeFileSync(join(dir, "pids"), "");
      const script = writeFixtureScript("printf '0' >&3 2>/dev/null; exit 19");
      let caught: unknown;
      try {
        await runIsolatedMigrationCommand({
          command: "bash",
          args: [script],
          cwd: dir,
          env: { ...MINIMAL_ENV, DATABASE_URL: SYNTHETIC_URL },
          timeoutMs: 5_000,
          maxBufferBytes: MIGRATION_MAX_BUFFER_BYTES,
        });
      } catch (error) {
        caught = error;
      }
      expectRedactedError(caught);
      const pids = readPids(join(dir, "pids"));
      expect(pids.filter(isPidAlive)).toEqual([]);
      const group = Number(readFileSync(join(dir, "group"), "utf8").trim());
      expect(isGroupGone(group)).toBe(true);
      expectSentinelAlive(peer);
    });

    it("rejects invalid timeout and buffer options without spawning", async () => {
      await expect(
        runIsolatedMigrationCommand({
          command: "true",
          args: [],
          timeoutMs: 0,
          maxBufferBytes: 1024,
        }),
      ).rejects.toThrow("timeout must be positive");
      await expect(
        runIsolatedMigrationCommand({
          command: "true",
          args: [],
          timeoutMs: 1_000,
          maxBufferBytes: -1,
        }),
      ).rejects.toThrow("buffer limit must be positive");
      expectSentinelAlive(peer);
    });

    it("isolates and cleans per-invocation private TMPDIR across normal, non-zero, timeout, overflow, and startup error", async () => {
      const callerTmp = join(dir, "caller-tmp");
      mkdirSync(callerTmp, { mode: 0o700 });
      const peerFile = join(callerTmp, "peer-sentinel.txt");
      writeFileSync(peerFile, "peer-intact");

      const limit = 64 * 1024;
      const cases = [
        {
          name: "normal",
          body: "exit 0",
          timeoutMs: 5_000,
          maxBufferBytes: MIGRATION_MAX_BUFFER_BYTES,
          shouldFail: false,
          expectSpawned: true,
        },
        {
          name: "non-zero",
          body: "exit 19",
          timeoutMs: 5_000,
          maxBufferBytes: MIGRATION_MAX_BUFFER_BYTES,
          shouldFail: true,
          expectSpawned: true,
        },
        {
          name: "timeout",
          body: 'sleep 10 & wait "$!"',
          timeoutMs: 300,
          maxBufferBytes: MIGRATION_MAX_BUFFER_BYTES,
          shouldFail: true,
          expectSpawned: true,
        },
        {
          name: "overflow",
          body: `head -c ${limit + 1} /dev/zero; sleep 10 & wait "$!"`,
          timeoutMs: 5_000,
          maxBufferBytes: limit,
          shouldFail: true,
          expectSpawned: true,
        },
        {
          name: "startup-error",
          body: "exit 0",
          shell: join(dir, "does-not-exist-shell"),
          timeoutMs: 5_000,
          maxBufferBytes: MIGRATION_MAX_BUFFER_BYTES,
          shouldFail: true,
          expectSpawned: false,
        },
      ];

      for (const testCase of cases) {
        const tmpRecord = join(dir, "child-tmpdir");
        const modeRecord = join(dir, "child-tmpdir-mode");
        rmSync(tmpRecord, { force: true });
        rmSync(modeRecord, { force: true });
        rmSync(join(dir, "group"), { force: true });
        const script = writeFixtureScript(`
printf '%s' "$TMPDIR" >child-tmpdir
stat -c '%a' "$TMPDIR" >child-tmpdir-mode
tmp_file="$(mktemp)"
printf '%s %s\\n' "${SYNTHETIC_MARKER}" "$DATABASE_URL" >"$tmp_file"
${testCase.body}
`);
        let caught: unknown;
        try {
          await runIsolatedMigrationCommand({
            command: "bash",
            args: [script],
            cwd: dir,
            env: {
              ...MINIMAL_ENV,
              DATABASE_URL: SYNTHETIC_URL,
              TMPDIR: callerTmp,
            },
            ...(testCase.shell !== undefined ? { shell: testCase.shell } : {}),
            timeoutMs: testCase.timeoutMs,
            maxBufferBytes: testCase.maxBufferBytes,
          });
        } catch (error) {
          caught = error;
        }

        if (testCase.shouldFail) {
          expectRedactedError(caught);
          expect((caught as Error).stack ?? "").not.toContain(callerTmp);
        } else {
          expect(caught).toBeUndefined();
        }

        if (testCase.expectSpawned) {
          const observedTmpDir = readFileSync(tmpRecord, "utf8");
          const observedMode = readFileSync(modeRecord, "utf8").trim();
          expect(
            observedTmpDir.startsWith(`${callerTmp}/voice-migration-tmp-`),
          ).toBe(true);
          expect(observedMode).toBe("700");
          expect(existsSync(observedTmpDir)).toBe(false);
          const group = Number(readFileSync(join(dir, "group"), "utf8").trim());
          expect(isGroupGone(group)).toBe(true);
        }

        expect(readdirSync(callerTmp, { recursive: true }).map(String)).toEqual(
          ["peer-sentinel.txt"],
        );
        expect(readFileSync(peerFile, "utf8")).toBe("peer-intact");
        expectSentinelAlive(peer);
      }
    });

    it("rejects non-existent env.TMPDIR with a redacted error", async () => {
      const missingTmp = join(dir, "missing-tmpdir-secret");
      let caught: unknown;
      try {
        await runIsolatedMigrationCommand({
          command: "true",
          args: [],
          cwd: dir,
          env: { ...MINIMAL_ENV, TMPDIR: missingTmp },
          timeoutMs: 5_000,
          maxBufferBytes: MIGRATION_MAX_BUFFER_BYTES,
        });
      } catch (error) {
        caught = error;
      }
      expectRedactedError(caught);
      expect((caught as Error).stack ?? "").not.toContain(
        "missing-tmpdir-secret",
      );
      expectSentinelAlive(peer);
    });
  },
);
