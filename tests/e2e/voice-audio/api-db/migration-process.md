# Migration Subprocess Group Cleanup

## Background

During isolated 3-call batch testing for `VOICE-E2E-COMPOSE-001-DEV-39` on commit
`5b8ff7de9d74`, database provisioning timed out at 180 seconds and the internal
process inventory reported leftover `bash` and `sleep` processes. The original
`tests/e2e/voice-audio/api-db/postgres-run.ts` (SHA-256
`c6e1bf4b29eb55a9eef0785595161d1d20a30e41c63fb6ff2985d0c3deb9a2fa`) matched
`c91dab4feb57` and used `child_process.execFile` without process-group cleanup.

This change fixes only the migration subprocess cleanup defect in
`postgres-run.ts` / `migration-process.ts`. It does **not** assume that the
leftover `bash`/`sleep` processes are the sole cause of the DEV-39 3-call
failure, and it remains independent of DEV-39's sequential database startup and
concurrent dialing work.

## Design (`migration-process.ts`)

`runIsolatedMigrationCommand` runs both `psql --version` and
`bash operations/database/db-apply.sh` inside a detached session (`detached:
true`) led by a minimal Bash supervisor:

```bash
trap 'kill -KILL -- "-$$"' TERM
"$@" 3>&- &
wait "$!"
printf '%s' "$?" >&3
kill -KILL -- "-$$"
```

Key properties:

- **Private process group only**: Only the live supervisor signals its own group
  (`kill -KILL -- "-$$"`). `set -e` is intentionally omitted so non-zero child
  exit statuses are still written on fd 3 before the group is terminated.
- **Unspoofable exit status**: The child executes with `3>&-`, so it cannot write
  a synthetic `0` to fd 3.
- **No recycled-PID signaling**: Node tracks `exited` via `exit`/`close`/`error`.
  A fallback `SIGKILL` grace timer (`MIGRATION_KILL_GRACE_MS = 2_000`) fires only
  while `exited === false`. After `exited === true`, only signal `0` is used to
  poll `process.kill(-pid, 0)` until `ESRCH` (up to
  `MIGRATION_GROUP_REAP_MAX_ATTEMPTS = 100` polls at `10 ms`).
- **Per-invocation private `TMPDIR`**: Each call creates a fresh `0700`
  `voice-migration-tmp-*` directory under the caller's `TMPDIR` (or
  `os.tmpdir()`), passes it as `TMPDIR` to the supervised process group, and
  removes only that private directory in `finally` after pipe close and
  process-group `ESRCH` settlement — before returning or rejecting. Thus
  `db-apply.sh`'s `mktemp` metadata and `tee` stderr files are never left
  behind at ledger verification or `DROP DATABASE` even under `SIGKILL`, while
  peer files in the caller's `TMPDIR` remain untouched.
- **Immediate startup-error settlement**: The `error` event settles the promise
  immediately instead of waiting for `close` or the timeout.
- **Preserved invariants**: `psql --version` (`5_000 ms`),
  `operations/database/db-apply.sh` (`180_000 ms`, `PGCONNECT_TIMEOUT=10`),
  `8 MiB` per-stream output limit, `127.0.0.1/voice_audio_control` check, OID
  pinning, migration ledger verification, and redacted error messages
  (`"Official voice audio database migration failed"` without `cause`, URL,
  environment, or child output).
- **No silent success**: A timed-out or overflowed migration always fails and
  cleans up its process group before `DROP DATABASE` runs.

## Scope & Limits

- Covers descendants that stay in the migration process group, including
  subtrees that ignore `SIGTERM` and redirect `stdin`/`stdout`/`stderr`.
- Intentionally detached descendants (`setsid`) or an externally killed
  supervisor are outside this mechanism; the isolated Docker runner uses
  `--init` to reap orphans.
- Verification uses offline synthetic tests and an isolated, no-network private
  PostgreSQL 16 + PostGIS container on the development VM. It is **not** D2
  live or D3 evidence (`livePasses = 0`).

## Local Verification Commands

```sh
timeout 90s env -u VOICE_AUDIO_PG_CONTROL_URL -u DATABASE_URL -u UV_BOOKING_TEST_DATABASE_URL VOICE_AUDIO_HOSTED_PG=0 \
  pnpm exec vitest run tests/e2e/voice-audio/api-db/migration-process.test.ts tests/e2e/voice-audio/api-db/postgres-run.test.ts --maxWorkers=2 --no-cache
timeout 90s env -u VOICE_AUDIO_PG_CONTROL_URL -u DATABASE_URL -u UV_BOOKING_TEST_DATABASE_URL VOICE_AUDIO_HOSTED_PG=0 \
  pnpm exec vitest run tests/e2e/voice-audio/api-db --maxWorkers=2 --no-cache
timeout 120s env NODE_OPTIONS=--max-old-space-size=4096 \
  pnpm exec tsc --noEmit -p tests/e2e/voice-audio/api-db/tsconfig.json --pretty false
timeout 60s pnpm exec eslint tests/e2e/voice-audio/api-db --max-warnings=0
```
