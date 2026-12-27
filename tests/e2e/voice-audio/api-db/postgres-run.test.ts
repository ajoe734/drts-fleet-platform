import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MIGRATION_APPLY_TIMEOUT_MS,
  MIGRATION_MAX_BUFFER_BYTES,
  MIGRATION_PSQL_CHECK_TIMEOUT_MS,
  migrationProcessRunner,
  runIsolatedMigrationCommand,
} from "./migration-process";
import { withVoiceAudioDatabase } from "./postgres-run";

const { Pool } = createRequire(
  new URL("../../../../apps/api/package.json", import.meta.url),
)("pg") as typeof import("pg");

const env = {
  VOICE_AUDIO_HOSTED_PG: "1",
  VOICE_AUDIO_PG_CONTROL_URL:
    "postgresql://synthetic@127.0.0.1/voice_audio_control",
};

describe("voice audio database ownership (offline PG client boundary)", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["transient", "collision", "replaced", "unavailable"])(
    "guards cleanup after %s",
    async (fault) => {
      const failure = new Error(fault);
      const use = vi.fn();
      const end = vi
        .spyOn(Pool.prototype, "end")
        .mockImplementation(async () => {});
      const drops: string[] = [];
      let name = "";
      let oid: string | undefined;
      let lookups = 0;
      const query = async (sql: string, params?: string[]) => {
        if (sql.startsWith("CREATE DATABASE")) {
          name = sql.split('"')[1]!;
          expect(name).toMatch(/^voice_audio_[0-9a-f]{32}$/);
          if (fault === "collision") {
            oid = "42";
            throw failure;
          }
          oid = /OID (\d+)/.exec(sql)?.[1] ?? "43";
        } else if (sql.startsWith("SELECT oid::text")) {
          expect(params).toEqual([name]);
          if (++lookups === 1 || fault === "unavailable") throw failure;
          if (fault === "replaced") oid = "42";
          return { rows: oid ? [{ oid }] : [] };
        } else if (sql.startsWith("DROP DATABASE")) {
          drops.push(sql);
          oid = undefined;
        } else {
          throw new Error("Unexpected control query");
        }
        return { rows: [] };
      };
      vi.spyOn(Pool.prototype, "query").mockImplementation(
        query as typeof Pool.prototype.query,
      );

      const result = withVoiceAudioDatabase(env, use);
      if (fault === "replaced") {
        await expect(result).rejects.toThrow("changed database identity");
      } else {
        await expect(result).rejects.toBe(failure);
      }
      expect(use).not.toHaveBeenCalled();
      expect(end).toHaveBeenCalledTimes(1);
      if (fault === "transient") {
        expect(drops).toEqual([`DROP DATABASE "${name}"`]);
        expect(oid).toBeUndefined();
        expect(lookups).toBe(3);
      } else {
        expect(drops).toEqual([]);
        expect(oid).toBeDefined();
        expect(lookups).toBe(fault === "collision" ? 0 : 2);
      }
    },
  );
});

const SYNTHETIC_SQL = "SELECT 1;\n";
const SYNTHETIC_MIGRATION_FILE = "V0001__synthetic.sql";
const SYNTHETIC_MARKER = "synthetic-migration-secret-never-log";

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

function readRecordedPids(filePath: string): number[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8").trim();
  return raw ? raw.split(/\s+/).map(Number) : [];
}

function readTickCount(filePath: string): number {
  if (!existsSync(filePath)) return 0;
  const raw = readFileSync(filePath, "utf8").trim();
  return raw ? raw.split(/\s+/).length : 0;
}

describe.skipIf(process.platform === "win32")(
  "voice audio database migration subprocess lifecycle (offline PG client boundary)",
  () => {
    let originalCwd: string;
    let originalPath: string | undefined;
    let originalTmpDir: string | undefined;
    let workDir: string;
    let peer: ChildProcess;
    let peerDone: Promise<unknown[]>;

    beforeEach(() => {
      originalCwd = process.cwd();
      originalPath = process.env.PATH;
      originalTmpDir = process.env.TMPDIR;
      workDir = mkdtempSync(join(tmpdir(), "voice-pg-run-lifecycle-"));
      mkdirSync(join(workDir, "operations/database"), { recursive: true });
      mkdirSync(join(workDir, "infra/migrations"), { recursive: true });
      writeFileSync(
        join(workDir, "infra/migrations", SYNTHETIC_MIGRATION_FILE),
        SYNTHETIC_SQL,
      );
      writeFileSync(join(workDir, "pids"), "");
      writeFileSync(join(workDir, "ticks"), "");
      writeFileSync(
        join(workDir, "psql"),
        "#!/bin/bash\n[[ $# == 1 && $1 == --version ]] || exit 97\nprintf 'psql (PostgreSQL) 16.16\\n'\n",
        { mode: 0o700 },
      );
      peer = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
      peerDone = once(peer, "close");
      process.chdir(workDir);
      process.env.PATH = `${workDir}:/usr/bin:/bin`;
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      process.chdir(originalCwd);
      process.env.PATH = originalPath;
      if (originalTmpDir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = originalTmpDir;
      }
      try {
        if (peer.exitCode === null && peer.signalCode === null) {
          peer.kill("SIGTERM");
        }
        await peerDone;
        expect(peer.pid).toBeGreaterThan(1);
        expect(isPidAlive(peer.pid!)).toBe(false);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    function setupMockPool(callerTmpDir?: string) {
      const end = vi
        .spyOn(Pool.prototype, "end")
        .mockImplementation(async () => {});
      const checksum = createHash("sha256").update(SYNTHETIC_SQL).digest("hex");
      let name = "";
      let oid: string | undefined;
      let dropped = false;
      let liveAtDrop: number[] = [];
      let groupGoneAtDrop: boolean | null = null;
      let liveAtLedger: number[] = [];
      let groupGoneAtLedger: boolean | null = null;
      let tmpEntriesAtDrop: string[] = [];
      let tmpEntriesAtLedger: string[] = [];

      const snapshotTmp = () =>
        callerTmpDir
          ? readdirSync(callerTmpDir, { recursive: true }).map(String).sort()
          : [];

      const snapshotProcessState = () => {
        const pids = readRecordedPids(join(workDir, "pids"));
        const live = pids.filter(isPidAlive);
        const groupPath = join(workDir, "group");
        const groupGone = existsSync(groupPath)
          ? isGroupGone(Number(readFileSync(groupPath, "utf8").trim()))
          : null;
        return { live, groupGone };
      };

      const query = async (sql: string, params?: string[]) => {
        if (sql.startsWith("CREATE DATABASE")) {
          name = sql.split('"')[1]!;
          oid = /OID (\d+)/.exec(sql)?.[1] ?? "43";
          return { rows: [] };
        }
        if (sql.startsWith("SELECT oid::text")) {
          return {
            rows: oid && params?.[0] === name ? [{ oid }] : [],
          };
        }
        if (sql.startsWith("SELECT version, file_name, checksum")) {
          const state = snapshotProcessState();
          liveAtLedger = state.live;
          groupGoneAtLedger = state.groupGone;
          tmpEntriesAtLedger = snapshotTmp();
          return {
            rows: [
              {
                version: "V0001",
                file_name: SYNTHETIC_MIGRATION_FILE,
                checksum,
              },
            ],
          };
        }
        if (sql.startsWith("SELECT current_setting('server_version')")) {
          return { rows: [{ postgres: "16.16", postgis: "3.4.3" }] };
        }
        if (sql.startsWith("DROP DATABASE")) {
          const state = snapshotProcessState();
          liveAtDrop = state.live;
          groupGoneAtDrop = state.groupGone;
          tmpEntriesAtDrop = snapshotTmp();
          dropped = true;
          oid = undefined;
          return { rows: [] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      };

      vi.spyOn(Pool.prototype, "query").mockImplementation(
        query as typeof Pool.prototype.query,
      );

      return {
        end,
        checksum,
        state: () => ({
          name,
          dropped,
          liveAtDrop,
          groupGoneAtDrop,
          liveAtLedger,
          groupGoneAtLedger,
          tmpEntriesAtDrop,
          tmpEntriesAtLedger,
        }),
      };
    }

    function installRealDbApply() {
      for (const file of ["db-apply.sh", "db-common.sh"]) {
        const dest = join(workDir, "operations/database", file);
        copyFileSync(join(originalCwd, "operations/database", file), dest);
        chmodSync(dest, 0o700);
      }
    }

    function createCallerTmpDir() {
      const callerTmpDir = join(workDir, "caller-tmp");
      mkdirSync(callerTmpDir, { mode: 0o700 });
      const peerFile = join(callerTmpDir, "peer-file.txt");
      writeFileSync(peerFile, "peer-file-content");
      process.env.TMPDIR = callerTmpDir;
      return { callerTmpDir, peerFile };
    }

    function writeDbApply(body: string) {
      writeFileSync(
        join(workDir, "operations/database/db-apply.sh"),
        `#!/bin/bash
printf '%s\\n' "$BASHPID" >>pids
read -r _ _ _ _ group _ </proc/self/stat
printf '%s' "$group" >group
printf '%s' "${SYNTHETIC_MARKER}"
printf '%s' "$DATABASE_URL" >&2
${body}
`,
        { mode: 0o700 },
      );
    }

    it("stops retrying TERM-ignoring bash descendants on timeout before dropping the DB", async () => {
      const pool = setupMockPool();
      writeDbApply(`
(
  trap '' TERM
  printf '%s\\n' "$BASHPID" >>pids
  : > ready
  for i in $(seq 1 20); do
    printf '1\\n' >>ticks
    sleep 0.1 &
    wait "$!"
  done
) </dev/null >/dev/null 2>&1 &
while [[ ! -e ready ]]; do sleep 0.005; done
sleep 10 &
wait "$!"
`);
      const spy = vi
        .spyOn(migrationProcessRunner, "run")
        .mockImplementation(async (options) => {
          if (options.command === "psql") {
            expect(options.args).toEqual(["--version"]);
            expect(options.timeoutMs).toBe(MIGRATION_PSQL_CHECK_TIMEOUT_MS);
            expect(options.maxBufferBytes).toBe(MIGRATION_MAX_BUFFER_BYTES);
            return runIsolatedMigrationCommand(options);
          }
          expect(options.command).toBe("bash");
          expect(options.args).toEqual(["operations/database/db-apply.sh"]);
          expect(options.timeoutMs).toBe(MIGRATION_APPLY_TIMEOUT_MS);
          expect(options.maxBufferBytes).toBe(MIGRATION_MAX_BUFFER_BYTES);
          expect(options.env?.PGCONNECT_TIMEOUT).toBe("10");
          expect(options.env?.DATABASE_URL).toMatch(
            /^postgresql:\/\/synthetic@127\.0\.0\.1\/voice_audio_[0-9a-f]{32}$/,
          );
          return runIsolatedMigrationCommand({ ...options, timeoutMs: 400 });
        });

      const use = vi.fn();
      let caught: unknown;
      try {
        await withVoiceAudioDatabase(env, use);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      const err = caught as Error & { cause?: unknown };
      expect(err.message).toBe(
        "Official voice audio database migration failed",
      );
      expect(err.stack ?? "").not.toContain(SYNTHETIC_MARKER);
      expect(err.stack ?? "").not.toContain("postgresql://");
      expect(err.cause).toBeUndefined();
      expect(use).not.toHaveBeenCalled();
      expect(spy).toHaveBeenCalledTimes(2);

      const snapshot = pool.state();
      expect(snapshot.dropped).toBe(true);
      expect(snapshot.liveAtDrop).toEqual([]);
      expect(snapshot.groupGoneAtDrop).toBe(true);
      expect(readRecordedPids(join(workDir, "pids")).length).toBe(2);

      const ticksAtReturn = readTickCount(join(workDir, "ticks"));
      await delay(300);
      expect(readTickCount(join(workDir, "ticks"))).toBe(ticksAtReturn);
      expect(peer.pid).toBeGreaterThan(1);
      expect(isPidAlive(peer.pid!)).toBe(true);
    });

    it("cleans up lingering TERM-ignoring descendants before ledger verification and use()", async () => {
      const pool = setupMockPool();
      writeDbApply(`
(
  trap '' TERM
  printf '%s\\n' "$BASHPID" >>pids
  sleep 10 &
  printf '%s\\n' "$!" >>pids
  : > ready
  wait "$!"
) </dev/null >/dev/null 2>&1 &
while [[ ! -e ready ]]; do sleep 0.005; done
exit 0
`);
      let schemaObserved: unknown;
      await withVoiceAudioDatabase(env, async (run) => {
        const pids = readRecordedPids(join(workDir, "pids"));
        expect(pids.length).toBe(3);
        expect(pids.filter(isPidAlive)).toEqual([]);
        expect(
          isGroupGone(
            Number(readFileSync(join(workDir, "group"), "utf8").trim()),
          ),
        ).toBe(true);
        schemaObserved = run.schema;
      });

      const snapshot = pool.state();
      expect(snapshot.liveAtLedger).toEqual([]);
      expect(snapshot.groupGoneAtLedger).toBe(true);
      expect(snapshot.dropped).toBe(true);
      expect(snapshot.liveAtDrop).toEqual([]);
      expect(snapshot.groupGoneAtDrop).toBe(true);
      expect(schemaObserved).toMatchObject({
        postgres: "16.16",
        postgis: "3.4.3",
        migrationCount: 1,
      });
      expect(peer.pid).toBeGreaterThan(1);
      expect(isPidAlive(peer.pid!)).toBe(true);
    });

    it("cleans up output overflow (>8 MiB) with lingering descendants before dropping the DB", async () => {
      const pool = setupMockPool();
      writeDbApply(`
(
  trap '' TERM
  printf '%s\\n' "$BASHPID" >>pids
  sleep 10 &
  printf '%s\\n' "$!" >>pids
  : > ready
  wait "$!"
) </dev/null >/dev/null 2>&1 &
while [[ ! -e ready ]]; do sleep 0.005; done
head -c ${MIGRATION_MAX_BUFFER_BYTES + 1} /dev/zero
`);
      const use = vi.fn();
      let caught: unknown;
      try {
        await withVoiceAudioDatabase(env, use);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      const err = caught as Error & { cause?: unknown };
      expect(err.message).toBe(
        "Official voice audio database migration failed",
      );
      expect(err.stack ?? "").not.toContain(SYNTHETIC_MARKER);
      expect(err.stack ?? "").not.toContain("postgresql://");
      expect(err.cause).toBeUndefined();
      expect(use).not.toHaveBeenCalled();

      const snapshot = pool.state();
      expect(snapshot.dropped).toBe(true);
      expect(snapshot.liveAtDrop).toEqual([]);
      expect(snapshot.groupGoneAtDrop).toBe(true);
      expect(readRecordedPids(join(workDir, "pids")).length).toBe(3);
      expect(peer.pid).toBeGreaterThan(1);
      expect(isPidAlive(peer.pid!)).toBe(true);
    });

    it("redacts startup errors and drops the DB cleanly when psql cannot spawn", async () => {
      const pool = setupMockPool();
      vi.spyOn(migrationProcessRunner, "run").mockImplementationOnce(
        (options) =>
          runIsolatedMigrationCommand({
            ...options,
            shell: join(workDir, "missing-shell"),
          }),
      );
      const use = vi.fn();
      let caught: unknown;
      const start = performance.now();
      try {
        await withVoiceAudioDatabase(env, use);
      } catch (error) {
        caught = error;
      }

      expect(performance.now() - start).toBeLessThan(1_000);
      expect(caught).toBeInstanceOf(Error);
      const err = caught as Error & { cause?: unknown };
      expect(err.message).toBe(
        "Official voice audio database migration failed",
      );
      expect(err.stack ?? "").not.toContain("postgresql://");
      expect(err.cause).toBeUndefined();
      expect(use).not.toHaveBeenCalled();
      expect(pool.state().dropped).toBe(true);
      expect(peer.pid).toBeGreaterThan(1);
      expect(isPidAlive(peer.pid!)).toBe(true);
    });

    it("restores caller TMPDIR on real db-apply.sh timeout without affecting peer files or processes", async () => {
      installRealDbApply();
      const { callerTmpDir, peerFile } = createCallerTmpDir();
      const pool = setupMockPool(callerTmpDir);
      writeFileSync(
        join(workDir, "psql"),
        `#!/bin/bash
if [[ $1 == --version ]]; then
  printf 'psql (PostgreSQL) 16.16\\n'
  exit 0
fi
if [[ $* == *" -tAc "* ]]; then
  printf 'f\\n'
  exit 0
fi
if [[ $* == *" -f "* ]]; then
  : > psql-invoked
  printf '%s %s\\n' "${SYNTHETIC_MARKER}" "$DATABASE_URL" >&2
  sleep 20
  exit 1
fi
exit 98
`,
        { mode: 0o700 },
      );

      const spy = vi
        .spyOn(migrationProcessRunner, "run")
        .mockImplementation(async (options) => {
          if (options.command === "psql") {
            expect(options.args).toEqual(["--version"]);
            expect(options.timeoutMs).toBe(MIGRATION_PSQL_CHECK_TIMEOUT_MS);
            expect(options.maxBufferBytes).toBe(MIGRATION_MAX_BUFFER_BYTES);
            return runIsolatedMigrationCommand(options);
          }
          expect(options.command).toBe("bash");
          expect(options.args).toEqual(["operations/database/db-apply.sh"]);
          expect(options.timeoutMs).toBe(MIGRATION_APPLY_TIMEOUT_MS);
          expect(options.maxBufferBytes).toBe(MIGRATION_MAX_BUFFER_BYTES);
          expect(options.env?.PGCONNECT_TIMEOUT).toBe("10");
          expect(options.env?.DATABASE_URL).toMatch(
            /^postgresql:\/\/synthetic@127\.0\.0\.1\/voice_audio_[0-9a-f]{32}$/,
          );
          return runIsolatedMigrationCommand({ ...options, timeoutMs: 800 });
        });

      const use = vi.fn();
      let caught: unknown;
      try {
        await withVoiceAudioDatabase(env, use);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      const err = caught as Error & { cause?: unknown };
      expect(err.message).toBe(
        "Official voice audio database migration failed",
      );
      expect(err.stack ?? "").not.toContain(SYNTHETIC_MARKER);
      expect(err.stack ?? "").not.toContain("postgresql://");
      expect(err.cause).toBeUndefined();
      expect(use).not.toHaveBeenCalled();
      expect(spy).toHaveBeenCalledTimes(2);
      expect(existsSync(join(workDir, "psql-invoked"))).toBe(true);

      const snapshot = pool.state();
      expect(snapshot.dropped).toBe(true);
      expect(snapshot.tmpEntriesAtDrop).toEqual(["peer-file.txt"]);
      expect(
        readdirSync(callerTmpDir, { recursive: true }).map(String).sort(),
      ).toEqual(["peer-file.txt"]);
      expect(readFileSync(peerFile, "utf8")).toBe("peer-file-content");
      expect(peer.pid).toBeGreaterThan(1);
      expect(isPidAlive(peer.pid!)).toBe(true);
    });

    it("restores caller TMPDIR on real db-apply.sh output overflow (>8 MiB) under production limits", async () => {
      installRealDbApply();
      const { callerTmpDir, peerFile } = createCallerTmpDir();
      const pool = setupMockPool(callerTmpDir);
      writeFileSync(
        join(workDir, "psql"),
        `#!/bin/bash
if [[ $1 == --version ]]; then
  printf 'psql (PostgreSQL) 16.16\\n'
  exit 0
fi
if [[ $* == *" -tAc "* ]]; then
  printf 'f\\n'
  exit 0
fi
if [[ $* == *" -f "* ]]; then
  : > psql-invoked
  printf '%s %s\\n' "${SYNTHETIC_MARKER}" "$DATABASE_URL" >&2
  head -c ${MIGRATION_MAX_BUFFER_BYTES + 1} /dev/zero
  sleep 15
  exit 1
fi
exit 98
`,
        { mode: 0o700 },
      );

      const use = vi.fn();
      let caught: unknown;
      const start = performance.now();
      try {
        await withVoiceAudioDatabase(env, use);
      } catch (error) {
        caught = error;
      }

      expect(performance.now() - start).toBeLessThan(5_000);
      expect(caught).toBeInstanceOf(Error);
      const err = caught as Error & { cause?: unknown };
      expect(err.message).toBe(
        "Official voice audio database migration failed",
      );
      expect(err.stack ?? "").not.toContain(SYNTHETIC_MARKER);
      expect(err.stack ?? "").not.toContain("postgresql://");
      expect(err.cause).toBeUndefined();
      expect(use).not.toHaveBeenCalled();
      expect(existsSync(join(workDir, "psql-invoked"))).toBe(true);

      const snapshot = pool.state();
      expect(snapshot.dropped).toBe(true);
      expect(snapshot.tmpEntriesAtDrop).toEqual(["peer-file.txt"]);
      expect(
        readdirSync(callerTmpDir, { recursive: true }).map(String).sort(),
      ).toEqual(["peer-file.txt"]);
      expect(readFileSync(peerFile, "utf8")).toBe("peer-file-content");
      expect(peer.pid).toBeGreaterThan(1);
      expect(isPidAlive(peer.pid!)).toBe(true);
    });

    it("restores caller TMPDIR on real db-apply.sh normal completion before ledger and DROP", async () => {
      installRealDbApply();
      const { callerTmpDir, peerFile } = createCallerTmpDir();
      const pool = setupMockPool(callerTmpDir);
      writeFileSync(
        join(workDir, "psql"),
        `#!/bin/bash
if [[ $1 == --version ]]; then
  printf 'psql (PostgreSQL) 16.16\\n'
  exit 0
fi
if [[ $* == *" -tAc "* ]]; then
  printf 'f\\n'
  exit 0
fi
if [[ $* == *" -f "* ]]; then
  : > psql-invoked
  exit 0
fi
exit 98
`,
        { mode: 0o700 },
      );

      let schemaObserved: unknown;
      await withVoiceAudioDatabase(env, async (run) => {
        schemaObserved = run.schema;
      });

      expect(existsSync(join(workDir, "psql-invoked"))).toBe(true);
      expect(schemaObserved).toMatchObject({
        postgres: "16.16",
        postgis: "3.4.3",
        migrationCount: 1,
      });
      const snapshot = pool.state();
      expect(snapshot.tmpEntriesAtLedger).toEqual(["peer-file.txt"]);
      expect(snapshot.dropped).toBe(true);
      expect(snapshot.tmpEntriesAtDrop).toEqual(["peer-file.txt"]);
      expect(
        readdirSync(callerTmpDir, { recursive: true }).map(String).sort(),
      ).toEqual(["peer-file.txt"]);
      expect(readFileSync(peerFile, "utf8")).toBe("peer-file-content");
      expect(peer.pid).toBeGreaterThan(1);
      expect(isPidAlive(peer.pid!)).toBe(true);
    });
  },
);
