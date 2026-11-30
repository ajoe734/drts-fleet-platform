import "reflect-metadata";

import { DatabaseService } from "../common/db";
import { AuditLogRepository } from "../modules/audit-notification/audit-log.repository";
import { IdentityRepository } from "../modules/identity/identity.repository";
import {
  FirstPlatformAdminBootstrapError,
  bootstrapFirstPlatformAdmin,
  readFirstPlatformAdminBootstrapInput,
} from "../modules/platform-admin/first-platform-admin-bootstrap";

/**
 * One-shot entry point run as a Cloud Run job by
 * .github/workflows/bootstrap-first-platform-admin.yml, using the deployed
 * API image. Inputs come from the job environment only:
 *   DATABASE_URL            (Secret Manager mount)
 *   BOOTSTRAP_ADMIN_EMAIL   (Secret Manager mount; never logged)
 *   BOOTSTRAP_ADMIN_DISPLAY_NAME (optional)
 *   BOOTSTRAP_REASON, BOOTSTRAP_EVIDENCE_REF, DRTS_ENV
 * Output is one JSON line with a masked email. Exit codes: 0 ok, 2 refused or
 * invalid, 1 unexpected failure.
 */
async function main(): Promise<number> {
  const input = readFirstPlatformAdminBootstrapInput(process.env);
  if (!process.env.DATABASE_URL) {
    throw new FirstPlatformAdminBootstrapError(
      "INVALID_INPUT",
      "DATABASE_URL is required; the bootstrap never writes to an in-memory store",
    );
  }
  const database = new DatabaseService();
  try {
    const result = await bootstrapFirstPlatformAdmin(input, {
      identity: new IdentityRepository(database),
      audit: new AuditLogRepository(database),
    });
    process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
    return 0;
  } finally {
    await database.onModuleDestroy();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    if (error instanceof FirstPlatformAdminBootstrapError) {
      process.stderr.write(
        `${JSON.stringify({ ok: false, code: error.code, message: error.message })}\n`,
      );
      process.exitCode = 2;
      return;
    }
    // Do not print driver errors verbatim: they can echo connection strings.
    // The error class and a short driver code (e.g. PostgreSQL SQLSTATE) are
    // enough to diagnose without leaking values.
    const driverCode = (error as { code?: unknown } | null)?.code;
    process.stderr.write(
      `${JSON.stringify({
        ok: false,
        code: "UNEXPECTED",
        error: error instanceof Error ? error.name : "unknown error",
        ...(typeof driverCode === "string" &&
        /^[A-Z0-9_]{1,32}$/.test(driverCode)
          ? { driverCode }
          : {}),
      })}\n`,
    );
    process.exitCode = 1;
  },
);
