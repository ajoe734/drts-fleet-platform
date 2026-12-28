import { createHash, randomInt, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { DatabaseService } from "../../../../apps/api/src/common/db";
import {
  MIGRATION_APPLY_TIMEOUT_MS,
  MIGRATION_MAX_BUFFER_BYTES,
  MIGRATION_PSQL_CHECK_TIMEOUT_MS,
  migrationProcessRunner,
} from "./migration-process";

const { Pool } = createRequire(
  new URL("../../../../apps/api/package.json", import.meta.url),
)("pg") as typeof import("pg");

/** The compose job must opt in and supply its disposable runner sidecar. */
export function hostedControlUrl(env: NodeJS.ProcessEnv): URL {
  if (env.VOICE_AUDIO_HOSTED_PG !== "1") {
    throw new Error("Voice audio PostgreSQL requires an authorized hosted run");
  }
  let url: URL;
  try {
    url = new URL(env.VOICE_AUDIO_PG_CONTROL_URL ?? "");
  } catch {
    throw new Error("Missing or invalid voice audio PostgreSQL control URL");
  }
  if (
    url.protocol !== "postgresql:" ||
    url.hostname !== "127.0.0.1" ||
    !url.username ||
    url.pathname !== "/voice_audio_control" ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Expected the dedicated loopback voice_audio_control database",
    );
  }
  return url;
}

type MigrationRow = { version: string; file_name: string; checksum: string };

const sha256 = (value: Buffer | string) =>
  createHash("sha256").update(value).digest("hex");

async function migrate(database: DatabaseService, connectionString: string) {
  try {
    // Check native psql before invoking db-apply, which has a developer Docker fallback.
    await migrationProcessRunner.run({
      command: "psql",
      args: ["--version"],
      env: process.env,
      timeoutMs: MIGRATION_PSQL_CHECK_TIMEOUT_MS,
      maxBufferBytes: MIGRATION_MAX_BUFFER_BYTES,
    });
    await migrationProcessRunner.run({
      command: "bash",
      args: ["operations/database/db-apply.sh"],
      env: {
        ...process.env,
        DATABASE_URL: connectionString,
        PGCONNECT_TIMEOUT: "10",
      },
      timeoutMs: MIGRATION_APPLY_TIMEOUT_MS,
      maxBufferBytes: MIGRATION_MAX_BUFFER_BYTES,
    });
  } catch {
    // execFile failures can carry the environment or unredacted child output.
    throw new Error("Official voice audio database migration failed");
  }

  const files = (await readdir("infra/migrations"))
    .filter((name) => /^V[0-9A-Z]+__.+\.sql$/.test(name))
    .sort();
  const expected = new Map(
    await Promise.all(
      files.map(
        async (name) =>
          [name, sha256(await readFile(`infra/migrations/${name}`))] as const,
      ),
    ),
  );
  const { rows } = await database.query<MigrationRow>(
    "SELECT version, file_name, checksum FROM admin.schema_migrations ORDER BY version",
  );
  // db-apply deduplicates identical migration signatures.
  const checksums = new Set(expected.values());
  if (
    checksums.size === 0 ||
    rows.length !== checksums.size ||
    rows.some(
      (row) =>
        expected.get(row.file_name) !== row.checksum ||
        row.version !== row.file_name.split("__")[0] ||
        !checksums.delete(row.checksum),
    )
  ) {
    throw new Error(
      "Official voice audio migration ledger differs from the checkout",
    );
  }

  const {
    rows: [engine],
  } = await database.query<{
    postgres: string;
    postgis: string;
  }>(
    "SELECT current_setting('server_version') AS postgres, postgis_lib_version() AS postgis",
  );
  if (!engine?.postgres || !engine.postgis) {
    throw new Error("Voice audio run requires PostgreSQL with PostGIS");
  }
  return {
    ...engine,
    migrationCount: rows.length,
    migrationSha256: sha256(JSON.stringify(rows)),
  };
}

export interface VoiceAudioDatabaseRun {
  runId: string;
  database: DatabaseService;
  /** Pass only to the isolated API process. Exclude from logs and evidence. */
  connectionString: string;
  schema: Awaited<ReturnType<typeof migrate>>;
}

/** Provision a fresh database per invocation. Stop the composed API before returning. */
export async function withVoiceAudioDatabase<T>(
  env: NodeJS.ProcessEnv,
  use: (run: VoiceAudioDatabaseRun) => Promise<T>,
): Promise<T> {
  const control = hostedControlUrl(env);
  const runId = randomUUID();
  const name = `voice_audio_${runId.replaceAll("-", "")}`;
  const admin = new Pool({
    connectionString: control.toString(),
    connectionTimeoutMillis: 5_000,
    statement_timeout: 20_000,
  });
  const databaseOid = async () => {
    const result = await admin.query<{ oid: string }>(
      "SELECT oid::text AS oid FROM pg_database WHERE datname = $1",
      [name],
    );
    return result.rows[0]?.oid;
  };
  // Pin the identity in CREATE itself. If the first catalog read fails we
  // must never adopt a replacement database just because its name matches.
  const requestedOid = randomInt(0x4000_0000, 0x8000_0000).toString();
  let cleanupAllowed = false;
  let database: DatabaseService | undefined;
  const cleanUpRun = async () => {
    await database?.onModuleDestroy();
    if (!cleanupAllowed) return;
    if ((await databaseOid()) !== requestedOid) {
      throw new Error(
        "Voice audio cleanup refused a changed database identity",
      );
    }
    // A leaked API connection makes cleanup fail; peers stay connected.
    await admin.query(`DROP DATABASE "${name}"`);
    if (await databaseOid()) {
      throw new Error("Voice audio cleanup could not verify database removal");
    }
  };
  try {
    await admin.query(
      `CREATE DATABASE "${name}" TEMPLATE template0 OID ${requestedOid}`,
    );
    cleanupAllowed = true;
    if ((await databaseOid()) !== requestedOid) {
      cleanupAllowed = false;
      throw new Error("Voice audio database ownership could not be verified");
    }

    const url = new URL(control);
    url.pathname = `/${name}`;
    database = new DatabaseService(
      new Pool({
        connectionString: url.toString(),
        connectionTimeoutMillis: 5_000,
        statement_timeout: 20_000,
        lock_timeout: 5_000,
      }),
    );
    const schema = await migrate(database, url.toString());
    return await use({
      runId,
      database,
      connectionString: url.toString(),
      schema,
    });
  } finally {
    try {
      await cleanUpRun();
    } finally {
      await admin.end();
    }
  }
}
