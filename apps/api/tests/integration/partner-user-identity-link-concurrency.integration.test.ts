import { randomUUID } from "node:crypto";

import { Pool } from "pg";
import { afterEach, describe, expect, it } from "vitest";

import { ApiRequestError } from "../../src/common/api-envelope";
import { DatabaseService } from "../../src/common/db";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { PartnerUserIdentityLinkRepository } from "../../src/modules/tenant-partner/partner-user-identity-link.repository";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";

const DATABASE_URL = process.env.DATABASE_URL;
const DEMO_PARTNER_ENTRY_SLUG = "bank-demo-alpha-airport";
const DEMO_PARTNER_INGRESS_KEY_ENV =
  "PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT";
const DEMO_PARTNER_INGRESS_KEY_VALUE = "pk_test_bank_demo_revoked_check";

type PidRow = {
  pid: number;
};

type LinkSummaryRow = {
  count: number;
  drts_passenger_id: string;
};

type RevokedLinkRow = {
  count: number;
  status: string;
  record_status: string;
  drts_passenger_id: string;
};

type GroupedLinkRow = {
  partner_user_ref: string;
  row_count: number;
  drts_passenger_id: string;
};

async function waitUntilBlockedOn(
  monitor: DatabaseService,
  blockingPid: number,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const blocked = await monitor.query<PidRow>(
      `
        SELECT pid
        FROM pg_stat_activity
        WHERE pid <> $1
          AND $1 = ANY (pg_blocking_pids(pid))
      `,
      [blockingPid],
    );
    if (blocked.rows.length > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `Timed out waiting for a PostgreSQL backend to block on pid ${blockingPid}.`,
  );
}

describe("partner user identity link PostgreSQL concurrency regression", () => {
  const databases: DatabaseService[] = [];
  const services: TenantPartnerService[] = [];
  const entrySlugsToDelete = new Set<string>();
  const specificLinksToDelete: {
    entrySlug: string;
    partnerUserRef: string;
  }[] = [];
  let savedReferralIngressKey: string | undefined;
  let referralIngressKeyOverridden = false;

  function createPoolDb(max = 10): DatabaseService {
    expect(DATABASE_URL).toBeTruthy();
    const db = new DatabaseService(
      new Pool({
        connectionString: DATABASE_URL,
        max,
      }),
    );
    databases.push(db);
    expect(db.isEnabled()).toBe(true);
    return db;
  }

  afterEach(async () => {
    for (const service of services.splice(0)) {
      service.onModuleDestroy();
    }

    if (referralIngressKeyOverridden) {
      if (savedReferralIngressKey === undefined) {
        delete process.env[DEMO_PARTNER_INGRESS_KEY_ENV];
      } else {
        process.env[DEMO_PARTNER_INGRESS_KEY_ENV] = savedReferralIngressKey;
      }
      savedReferralIngressKey = undefined;
      referralIngressKeyOverridden = false;
    }

    if (
      DATABASE_URL &&
      (entrySlugsToDelete.size > 0 || specificLinksToDelete.length > 0)
    ) {
      const cleanupDb = new DatabaseService(
        new Pool({ connectionString: DATABASE_URL, max: 1 }),
      );
      try {
        if (entrySlugsToDelete.size > 0) {
          await cleanupDb.query(
            `
              DELETE FROM admin.phase1_partner_user_identity_links
              WHERE entry_slug = ANY($1::text[])
            `,
            [Array.from(entrySlugsToDelete)],
          );
        }
        for (const item of specificLinksToDelete) {
          await cleanupDb.query(
            `
              DELETE FROM admin.phase1_partner_user_identity_links
              WHERE entry_slug = $1
                AND partner_user_ref = $2
            `,
            [item.entrySlug, item.partnerUserRef],
          );
        }
      } finally {
        entrySlugsToDelete.clear();
        specificLinksToDelete.length = 0;
        await cleanupDb.onModuleDestroy();
      }
    }

    for (const db of databases.splice(0)) {
      await db.onModuleDestroy();
    }
  });

  it("resolves the committed passenger id when a concurrent first insert waits on the primary-key lock until commit", async () => {
    const holderDb = createPoolDb(2);
    const contenderDb = createPoolDb(2);
    const monitorDb = createPoolDb(2);
    const contenderRepo = new PartnerUserIdentityLinkRepository(contenderDb);

    const entrySlug = `partner-link-lock-${randomUUID()}`;
    const partnerUserRef = `partner-user-${randomUUID()}`;
    const winnerPassengerId = `passenger_winner_${randomUUID()}`;
    const winnerNow = "2026-12-31T08:00:00.000Z";
    const contenderNow = "2026-12-31T08:00:01.000Z";
    entrySlugsToDelete.add(entrySlug);

    const winnerRecord = {
      entrySlug,
      partnerUserRef,
      drtsPassengerId: winnerPassengerId,
      status: "active",
      consentScope: "passenger_identity_link",
      linkedAt: winnerNow,
      lastSeenAt: winnerNow,
      createdAt: winnerNow,
      updatedAt: winnerNow,
    };

    const holderClient = await holderDb.connect();
    let txOpen = false;
    let contenderPromise: Promise<
      Awaited<ReturnType<PartnerUserIdentityLinkRepository["resolveOrCreate"]>>
    > | null = null;
    try {
      await holderClient.query("BEGIN");
      txOpen = true;
      const pidResult = await holderClient.query<PidRow>(
        "SELECT pg_backend_pid() AS pid",
      );
      const blockingPid = pidResult.rows[0]?.pid;
      expect(typeof blockingPid).toBe("number");

      await holderClient.query(
        `
          INSERT INTO admin.phase1_partner_user_identity_links (
            entry_slug,
            partner_user_ref,
            drts_passenger_id,
            status,
            consent_scope,
            linked_at,
            last_seen_at,
            created_at,
            updated_at,
            record
          ) VALUES (
            $1, $2, $3, 'active', 'passenger_identity_link',
            $4::timestamptz, $4::timestamptz, $4::timestamptz, $4::timestamptz,
            $5::jsonb
          )
        `,
        [
          entrySlug,
          partnerUserRef,
          winnerPassengerId,
          winnerNow,
          JSON.stringify(winnerRecord),
        ],
      );

      contenderPromise = contenderRepo.resolveOrCreate({
        entrySlug,
        partnerUserRef,
        now: contenderNow,
      });

      await waitUntilBlockedOn(monitorDb, blockingPid!);
      await holderClient.query("COMMIT");
      txOpen = false;
    } catch (error) {
      if (txOpen) {
        try {
          await holderClient.query("ROLLBACK");
        } catch {
          // Preserve original error after best-effort rollback.
        }
      }
      if (contenderPromise) {
        await contenderPromise.catch(() => undefined);
      }
      throw error;
    } finally {
      holderClient.release();
    }

    const resolved = await contenderPromise!;
    expect(resolved.drtsPassengerId).toBe(winnerPassengerId);
    expect(resolved.status).toBe("active");
    expect(resolved.linkedAt).toBe(winnerNow);
    expect(resolved.createdAt).toBe(winnerNow);

    const persisted = await monitorDb.query<LinkSummaryRow>(
      `
        SELECT
          COUNT(*)::int AS count,
          MIN(drts_passenger_id) AS drts_passenger_id
        FROM admin.phase1_partner_user_identity_links
        WHERE entry_slug = $1
          AND partner_user_ref = $2
      `,
      [entrySlug, partnerUserRef],
    );
    expect(persisted.rows[0]?.count).toBe(1);
    expect(persisted.rows[0]?.drts_passenger_id).toBe(winnerPassengerId);
  });

  it("succeeds across 60 rounds of 6 concurrent first-link requests and persists exactly one passenger row per user", async () => {
    const ROUNDS = 60;
    const CONCURRENCY = 6;
    const db = createPoolDb(10);
    const repo = new PartnerUserIdentityLinkRepository(db);
    const entrySlug = `partner-link-race-${randomUUID()}`;
    entrySlugsToDelete.add(entrySlug);

    let roundsWithFailure = 0;
    let fulfilledCalls = 0;
    let rejectedCalls = 0;
    let sampleError: string | null = null;
    const expectedPassengerByRef = new Map<string, string>();
    const mismatchedRounds: string[] = [];

    for (let i = 0; i < ROUNDS; i++) {
      const partnerUserRef = `partner-race-user-${i}-${randomUUID()}`;
      const settled = await Promise.allSettled(
        Array.from({ length: CONCURRENCY }, () =>
          repo.resolveOrCreate({ entrySlug, partnerUserRef }),
        ),
      );

      let roundFailed = false;
      const roundIds = new Set<string>();
      for (const result of settled) {
        if (result.status === "fulfilled") {
          fulfilledCalls++;
          roundIds.add(result.value.drtsPassengerId);
        } else {
          roundFailed = true;
          rejectedCalls++;
          if (!sampleError) {
            const reason = result.reason;
            sampleError =
              reason instanceof Error ? reason.message : String(reason);
          }
        }
      }

      if (roundFailed) {
        roundsWithFailure++;
      } else if (roundIds.size !== 1) {
        mismatchedRounds.push(
          `${partnerUserRef}: distinct=${roundIds.size} (${Array.from(roundIds).join(",")})`,
        );
      } else {
        expectedPassengerByRef.set(partnerUserRef, Array.from(roundIds)[0]!);
      }
    }

    const totalCalls = ROUNDS * CONCURRENCY;
    const summary = JSON.stringify({
      rounds: ROUNDS,
      concurrency: CONCURRENCY,
      roundsWithFailure,
      fulfilledCalls,
      rejectedCalls,
      totalCalls,
      sampleError,
    });
    process.stdout.write(`PARTNER_LINK_RACE_SUMMARY ${summary}\n`);

    expect(
      roundsWithFailure,
      `Concurrent first-link race failed: ${summary}`,
    ).toBe(0);
    expect(
      rejectedCalls,
      `Concurrent first-link race rejected: ${summary}`,
    ).toBe(0);
    expect(fulfilledCalls).toBe(totalCalls);
    expect(mismatchedRounds).toEqual([]);

    const grouped = await db.query<GroupedLinkRow>(
      `
        SELECT
          partner_user_ref,
          COUNT(*)::int AS row_count,
          MIN(drts_passenger_id) AS drts_passenger_id
        FROM admin.phase1_partner_user_identity_links
        WHERE entry_slug = $1
        GROUP BY partner_user_ref
      `,
      [entrySlug],
    );
    expect(grouped.rows).toHaveLength(ROUNDS);
    for (const row of grouped.rows) {
      expect(row.row_count).toBe(1);
      expect(row.drts_passenger_id).toBe(
        expectedPassengerByRef.get(row.partner_user_ref),
      );
    }
  }, 60_000);

  it("preserves existing active and revoked links without overwriting and keeps PARTNER_USER_IDENTITY_REVOKED 403 via issuePartnerIngressHandoff", async () => {
    const holderDb = createPoolDb(2);
    const contenderDb = createPoolDb(2);
    const monitorDb = createPoolDb(2);
    const contenderRepo = new PartnerUserIdentityLinkRepository(contenderDb);

    // Sub-check A: existing active link is preserved without overwrite.
    const activeEntrySlug = `partner-link-active-${randomUUID()}`;
    const activeUserRef = `partner-active-${randomUUID()}`;
    entrySlugsToDelete.add(activeEntrySlug);

    const first = await contenderRepo.resolveOrCreate({
      entrySlug: activeEntrySlug,
      partnerUserRef: activeUserRef,
      now: "2026-12-31T08:00:00.000Z",
    });
    const second = await contenderRepo.resolveOrCreate({
      entrySlug: activeEntrySlug,
      partnerUserRef: activeUserRef,
      now: "2026-12-31T09:00:00.000Z",
    });
    expect(second.drtsPassengerId).toBe(first.drtsPassengerId);
    expect(second.linkedAt).toBe(first.linkedAt);
    expect(second.createdAt).toBe(first.createdAt);

    const activeRow = await monitorDb.query<LinkSummaryRow>(
      `
        SELECT
          COUNT(*)::int AS count,
          MIN(drts_passenger_id) AS drts_passenger_id
        FROM admin.phase1_partner_user_identity_links
        WHERE entry_slug = $1
          AND partner_user_ref = $2
      `,
      [activeEntrySlug, activeUserRef],
    );
    expect(activeRow.rows[0]?.count).toBe(1);
    expect(activeRow.rows[0]?.drts_passenger_id).toBe(first.drtsPassengerId);

    // Sub-check B: concurrent wait on a revoked insert returns the revoked row
    // verbatim, and issuePartnerIngressHandoff rejects with 403.
    const revokedUserRef = `partner-revoked-${randomUUID()}`;
    const revokedPassengerId = `passenger_revoked_${randomUUID()}`;
    const revokedAt = "2026-12-31T08:00:00.000Z";
    specificLinksToDelete.push({
      entrySlug: DEMO_PARTNER_ENTRY_SLUG,
      partnerUserRef: revokedUserRef,
    });

    const revokedRecord = {
      entrySlug: DEMO_PARTNER_ENTRY_SLUG,
      partnerUserRef: revokedUserRef,
      drtsPassengerId: revokedPassengerId,
      status: "revoked",
      consentScope: "passenger_identity_link",
      linkedAt: revokedAt,
      lastSeenAt: revokedAt,
      createdAt: revokedAt,
      updatedAt: revokedAt,
    };

    const holderClient = await holderDb.connect();
    let txOpen = false;
    let contenderPromise: Promise<
      Awaited<ReturnType<PartnerUserIdentityLinkRepository["resolveOrCreate"]>>
    > | null = null;
    try {
      await holderClient.query("BEGIN");
      txOpen = true;
      const pidResult = await holderClient.query<PidRow>(
        "SELECT pg_backend_pid() AS pid",
      );
      const blockingPid = pidResult.rows[0]?.pid;
      expect(typeof blockingPid).toBe("number");

      await holderClient.query(
        `
          INSERT INTO admin.phase1_partner_user_identity_links (
            entry_slug,
            partner_user_ref,
            drts_passenger_id,
            status,
            consent_scope,
            linked_at,
            last_seen_at,
            created_at,
            updated_at,
            record
          ) VALUES (
            $1, $2, $3, 'revoked', 'passenger_identity_link',
            $4::timestamptz, $4::timestamptz, $4::timestamptz, $4::timestamptz,
            $5::jsonb
          )
        `,
        [
          DEMO_PARTNER_ENTRY_SLUG,
          revokedUserRef,
          revokedPassengerId,
          revokedAt,
          JSON.stringify(revokedRecord),
        ],
      );

      contenderPromise = contenderRepo.resolveOrCreate({
        entrySlug: DEMO_PARTNER_ENTRY_SLUG,
        partnerUserRef: revokedUserRef,
        now: "2026-12-31T08:05:00.000Z",
      });

      await waitUntilBlockedOn(monitorDb, blockingPid!);
      await holderClient.query("COMMIT");
      txOpen = false;
    } catch (error) {
      if (txOpen) {
        try {
          await holderClient.query("ROLLBACK");
        } catch {
          // Preserve original error after best-effort rollback.
        }
      }
      if (contenderPromise) {
        await contenderPromise.catch(() => undefined);
      }
      throw error;
    } finally {
      holderClient.release();
    }

    const resolved = await contenderPromise!;
    expect(resolved.status).toBe("revoked");
    expect(resolved.drtsPassengerId).toBe(revokedPassengerId);

    savedReferralIngressKey = process.env[DEMO_PARTNER_INGRESS_KEY_ENV];
    referralIngressKeyOverridden = true;
    process.env[DEMO_PARTNER_INGRESS_KEY_ENV] = DEMO_PARTNER_INGRESS_KEY_VALUE;

    const service = new TenantPartnerService(
      new AuditNotificationService(),
      undefined,
      undefined,
      undefined,
      undefined,
      contenderRepo,
    );
    services.push(service);

    let caught: unknown;
    try {
      await service.issuePartnerIngressHandoff({
        entrySlug: DEMO_PARTNER_ENTRY_SLUG,
        apiKey: DEMO_PARTNER_INGRESS_KEY_VALUE,
        partnerUserRef: revokedUserRef,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiRequestError);
    expect((caught as ApiRequestError).getStatus()).toBe(403);
    expect((caught as ApiRequestError).code).toBe(
      "PARTNER_USER_IDENTITY_REVOKED",
    );

    const persistedRevoked = await monitorDb.query<RevokedLinkRow>(
      `
        SELECT
          COUNT(*)::int AS count,
          MIN(status) AS status,
          MIN(record->>'status') AS record_status,
          MIN(drts_passenger_id) AS drts_passenger_id
        FROM admin.phase1_partner_user_identity_links
        WHERE entry_slug = $1
          AND partner_user_ref = $2
      `,
      [DEMO_PARTNER_ENTRY_SLUG, revokedUserRef],
    );
    expect(persistedRevoked.rows[0]?.count).toBe(1);
    expect(persistedRevoked.rows[0]?.status).toBe("revoked");
    expect(persistedRevoked.rows[0]?.record_status).toBe("revoked");
    expect(persistedRevoked.rows[0]?.drts_passenger_id).toBe(
      revokedPassengerId,
    );
  });
});
