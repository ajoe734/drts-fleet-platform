import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

export const MIGRATION_PSQL_CHECK_TIMEOUT_MS = 5_000;
export const MIGRATION_APPLY_TIMEOUT_MS = 180_000;
export const MIGRATION_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
export const MIGRATION_GROUP_REAP_POLL_MS = 10;
export const MIGRATION_GROUP_REAP_MAX_ATTEMPTS = 100;
export const MIGRATION_KILL_GRACE_MS = 2_000;

/**
 * The isolated Linux runner uses --init to reap orphans. Run the command in a
 * detached session whose live supervisor signals only its own process group.
 * Do not enable `set -e`, because a non-zero child exit status must still be
 * reported on fd 3 before the supervisor terminates the remaining group.
 */
export const MIGRATION_SUPERVISOR_SCRIPT = `
trap 'kill -KILL -- "-$$"' TERM
"$@" 3>&- &
wait "$!"
printf '%s' "$?" >&3
kill -KILL -- "-$$"
`;

export interface MigrationCommandOptions {
  command: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs: number;
  maxBufferBytes: number;
  shell?: string;
  killGraceMs?: number;
  groupReapPollMs?: number;
  groupReapMaxAttempts?: number;
}

const MAX_STATUS_BYTES = 16;

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

/**
 * Executes a migration command inside a dedicated process group with a fresh
 * private (0700) TMPDIR created under the caller's TMPDIR (or os.tmpdir()),
 * and waits for the entire group to disappear before removing only that
 * private directory in finally. This ensures SIGKILL aborts cannot leave
 * mktemp/tee files or child diagnostics behind. Never signals a reaped PID
 * and never attaches raw command output, environment, or child errors.
 */
export async function runIsolatedMigrationCommand(
  options: MigrationCommandOptions,
): Promise<void> {
  const {
    command,
    args,
    env,
    cwd,
    timeoutMs,
    maxBufferBytes,
    shell = "bash",
    killGraceMs = MIGRATION_KILL_GRACE_MS,
    groupReapPollMs = MIGRATION_GROUP_REAP_POLL_MS,
    groupReapMaxAttempts = MIGRATION_GROUP_REAP_MAX_ATTEMPTS,
  } = options;

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Migration process timeout must be positive");
  }
  if (!Number.isFinite(maxBufferBytes) || maxBufferBytes <= 0) {
    throw new Error("Migration process buffer limit must be positive");
  }
  if (
    !Number.isFinite(killGraceMs) ||
    killGraceMs < 0 ||
    !Number.isFinite(groupReapPollMs) ||
    groupReapPollMs < 0 ||
    !Number.isInteger(groupReapMaxAttempts) ||
    groupReapMaxAttempts < 0
  ) {
    throw new Error("Migration process cleanup options are invalid");
  }
  if (process.platform === "win32") {
    throw new Error("Migration process group isolation requires POSIX");
  }

  const baseTmpDir =
    env?.TMPDIR && env.TMPDIR.length > 0 ? env.TMPDIR : tmpdir();
  let privateTmpDir: string;
  try {
    privateTmpDir = await mkdtemp(join(baseTmpDir, "voice-migration-tmp-"));
  } catch {
    throw new Error("Migration process failed");
  }

  let cleanupFailed = false;
  try {
    const childEnv: NodeJS.ProcessEnv = {
      ...(env ?? process.env),
      TMPDIR: privateTmpDir,
    };

    const child = spawn(
      shell,
      [
        "-c",
        MIGRATION_SUPERVISOR_SCRIPT,
        "migration-supervisor",
        command,
        ...args,
      ],
      {
        cwd,
        detached: true,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      },
    );

    const pid = child.pid;
    let exited = false;
    let status = "";
    let statusOverflow = false;
    let failed = false;
    let stopRequested = false;
    let killGraceTimer: NodeJS.Timeout | undefined;

    const clearKillGraceTimer = () => {
      if (killGraceTimer !== undefined) {
        clearTimeout(killGraceTimer);
        killGraceTimer = undefined;
      }
    };

    const stop = () => {
      failed = true;
      if (stopRequested) return;
      stopRequested = true;
      if (exited || !pid || pid <= 1) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // Process may have exited between the check and signal delivery.
      }
      killGraceTimer = setTimeout(() => {
        // While exited is false, Node has not reaped child so pid/pgid cannot be recycled.
        if (exited || pid <= 1) return;
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Group may already be gone.
        }
      }, killGraceMs);
      killGraceTimer.unref?.();
    };

    const timeoutTimer = setTimeout(stop, timeoutMs);
    timeoutTimer.unref?.();

    // Only the supervisor holds fd 3; the child runs with 3>&- and cannot spoof exit 0.
    const statusStream = child.stdio[3] as Readable | null;
    if (statusStream) {
      statusStream.on("data", (chunk: Buffer) => {
        if (status.length + chunk.length > MAX_STATUS_BYTES) {
          statusOverflow = true;
          stop();
          return;
        }
        status += chunk.toString("utf8");
      });
      statusStream.on("error", () => {
        failed = true;
      });
    }

    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      let bytes = 0;
      stream.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBufferBytes) stop();
      });
      stream.on("error", () => {
        failed = true;
      });
    }

    let result: {
      signal: NodeJS.Signals | null;
      spawnError: boolean;
    };
    try {
      result = await new Promise<{
        signal: NodeJS.Signals | null;
        spawnError: boolean;
      }>((resolve) => {
        let settled = false;
        const finish = (outcome: {
          signal: NodeJS.Signals | null;
          spawnError: boolean;
        }) => {
          if (settled) return;
          settled = true;
          exited = true;
          clearKillGraceTimer();
          resolve(outcome);
        };
        child.once("error", () => {
          failed = true;
          finish({ signal: null, spawnError: true });
        });
        child.once("exit", () => {
          exited = true;
          clearKillGraceTimer();
        });
        child.once("close", (_code, signal) => {
          finish({ signal, spawnError: false });
        });
      });
    } finally {
      clearTimeout(timeoutTimer);
      clearKillGraceTimer();
      for (const stream of [child.stdout, child.stderr, statusStream]) {
        if (stream && !stream.destroyed) {
          stream.destroy();
        }
      }
    }

    // `close` covers inherited pipes, not descendants that redirected stdio.
    // Use only signal 0 after exit so we never send a destructive signal to a recycled PGID.
    if (!result.spawnError && pid && pid > 1) {
      for (let attempt = 0; ; attempt++) {
        try {
          process.kill(-pid, 0);
        } catch (error) {
          if (isErrnoCode(error, "ESRCH")) break;
          throw new Error("Migration process group verification failed");
        }
        if (attempt >= groupReapMaxAttempts) {
          throw new Error("Migration process group still present");
        }
        await delay(groupReapPollMs);
      }
    }

    if (
      result.spawnError ||
      failed ||
      statusOverflow ||
      result.signal !== "SIGKILL" ||
      status !== "0"
    ) {
      throw new Error("Migration process failed");
    }
  } finally {
    try {
      await rm(privateTmpDir, { recursive: true, force: true });
    } catch {
      cleanupFailed = true;
    }
  }
  if (cleanupFailed) {
    throw new Error("Migration process failed");
  }
}

export const migrationProcessRunner = {
  run: runIsolatedMigrationCommand,
};
