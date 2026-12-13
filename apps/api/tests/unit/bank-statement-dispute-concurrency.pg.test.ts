import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { getIamTenantRoleScopes } from "@drts/contracts";
import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { DatabaseService } from "../../src/common/db";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { BillingSettlementController } from "../../src/modules/billing-settlement/billing-settlement.controller";
import { BillingSettlementRepository } from "../../src/modules/billing-settlement/billing-settlement.repository";
import { BillingSettlementService } from "../../src/modules/billing-settlement/billing-settlement.service";

// Real PostgreSQL concurrency regression for F4 & R2.3 on the formal migrated
// schema (V0011 ops.phase1_owned_orders / ops.phase1_driver_tasks + V0033
// billing.phase1_reconciliation_issues) using the production
// BillingSettlementRepository across two independent DatabaseService pools.
//
// Runs automatically in hosted CI `product_api_unit` (.github/workflows/ci.yml:515-553)
// where DATABASE_URL points to the migrated PostGIS 16 instance.
// On this VM without local PostgreSQL/Docker (AGENTS.md VM restriction),
// Vitest explicitly skips this suite when DATABASE_URL is unset.

function buildFinanceIdentity(tenantId: string): BootstrapRequestIdentity {
  return {
    authMode: "jwt_bearer",
    actorType: "tenant_admin",
    actorId: `bank-console:${tenantId}:bank_finance`,
    realm: "tenant",
    tenantId,
    partnerId: null,
    roleFamilies: ["tenant"],
    roles: ["tenant_finance_admin"],
    scopes: [...getIamTenantRoleScopes("tenant_finance_admin")],
    requestId: `req-pg-${randomUUID()}`,
  };
}

function buildPlatformIdentity(): BootstrapRequestIdentity {
  return {
    authMode: "jwt_bearer",
    actorType: "platform_admin",
    actorId: "ops-settlement-operator-pg",
    realm: "platform",
    tenantId: null,
    partnerId: null,
    roleFamilies: ["platform"],
    roles: ["platform_admin"],
    scopes: ["billing:read", "billing:write"],
    requestId: `req-pg-ops-${randomUUID()}`,
  };
}

describe.skipIf(!process.env.DATABASE_URL)(
  "Bank settlement statement dispute concurrency on migrated PostgreSQL (F4 / R2.3)",
  () => {
    const databases: DatabaseService[] = [];
    const createdTenants: string[] = [];
    const createdOrderIds: string[] = [];
    const createdTaskIds: string[] = [];

    async function seedCompletedCardBenefitTrip(
      db: DatabaseService,
      input: { tenantId: string; orderId: string; completedAt: string },
    ) {
      const taskId = `task-pg-${randomUUID()}`;
      const orderNo = `ORD-PG-${randomUUID().slice(0, 12)}`;
      const dispatchJobId = `job-pg-${randomUUID()}`;
      const assignmentId = `asgn-pg-${randomUUID()}`;

      createdTenants.push(input.tenantId);
      createdOrderIds.push(input.orderId);
      createdTaskIds.push(taskId);

      const orderRecord = {
        orderId: input.orderId,
        orderNo,
        tenantId: input.tenantId,
        passenger: { passengerId: `rider-pg-${input.orderId}` },
        bookingId: `booking-${input.orderId}`,
        status: "completed",
        completedAt: input.completedAt,
        updatedAt: input.completedAt,
        orderSource: "portal",
        serviceBucket: "business_dispatch",
        businessDispatchSubtype: "credit_card_airport_transfer",
        costCenter: null,
        partnerId: "partner-bank-issuer",
        partnerProgramId: "program-airport-elite",
        partnerEntrySlug: "bank-airport-elite",
        eligibilityVerificationId: `elig-${input.orderId}`,
        issuerAuthorizationRef: `AUTH-PG-${input.orderId}`,
        benefitReference: `BEN-PG-${input.orderId}`,
        serviceProduct: "credit_card_airport_transfer",
        quotedFare: { amountMinor: 145000, currency: "TWD" },
      };

      const taskRecord = {
        taskId,
        orderId: input.orderId,
        driverId: "driver-bank-pg-001",
        status: "completed",
        completedAt: input.completedAt,
        updatedAt: input.completedAt,
        fare: { amountMinor: 145000, currency: "TWD" },
      };

      await db.query(
        `
          INSERT INTO ops.phase1_owned_orders (
            order_id,
            order_no,
            status,
            order_source,
            service_bucket,
            dispatch_semantics,
            created_at,
            updated_at,
            record
          ) VALUES ($1, $2, 'completed', 'portal', 'business_dispatch', 'owned_fleet', $3, $3, $4::jsonb)
        `,
        [input.orderId, orderNo, input.completedAt, JSON.stringify(orderRecord)],
      );

      await db.query(
        `
          INSERT INTO ops.phase1_driver_tasks (
            task_id,
            order_id,
            dispatch_job_id,
            assignment_id,
            status,
            created_at,
            updated_at,
            record
          ) VALUES ($1, $2, $3, $4, 'completed', $5, $5, $6::jsonb)
        `,
        [
          taskId,
          input.orderId,
          dispatchJobId,
          assignmentId,
          input.completedAt,
          JSON.stringify(taskRecord),
        ],
      );
    }

    function createDualInstances() {
      const dbA = new DatabaseService();
      const dbB = new DatabaseService();
      databases.push(dbA, dbB);
      const repoA = new BillingSettlementRepository(dbA);
      const repoB = new BillingSettlementRepository(dbB);
      const auditA = new AuditNotificationService();
      const auditB = new AuditNotificationService();
      const serviceA = new BillingSettlementService(auditA, repoA);
      const serviceB = new BillingSettlementService(auditB, repoB);
      const controllerA = new BillingSettlementController(serviceA);
      const controllerB = new BillingSettlementController(serviceB);
      return {
        dbA,
        dbB,
        repoA,
        repoB,
        auditA,
        auditB,
        serviceA,
        serviceB,
        controllerA,
        controllerB,
      };
    }

    afterEach(async () => {
      const cleanupDb = databases[0];
      try {
        if (cleanupDb && createdTenants.length > 0) {
          await cleanupDb.query(
            `DELETE FROM billing.phase1_reconciliation_issues
              WHERE COALESCE(record->>'tenantId', '') = ANY($1::text[])`,
            [createdTenants],
          );
        }
        if (cleanupDb && createdTaskIds.length > 0) {
          await cleanupDb.query(
            `DELETE FROM ops.phase1_driver_tasks
              WHERE task_id = ANY($1::text[])`,
            [createdTaskIds],
          );
        }
        if (cleanupDb && createdOrderIds.length > 0) {
          await cleanupDb.query(
            `DELETE FROM ops.phase1_owned_orders
              WHERE order_id = ANY($1::text[])`,
            [createdOrderIds],
          );
        }
      } finally {
        createdTenants.length = 0;
        createdOrderIds.length = 0;
        createdTaskIds.length = 0;
        await Promise.all(
          databases.splice(0).map((db) => db.onModuleDestroy()),
        );
      }
    });

    it("F4 PG dual-connection: concurrent POST disputes on two pools leave exactly one issue, one audit, one notice, and 409 for the loser", async () => {
      const { dbA, auditA, auditB, controllerA, controllerB } =
        createDualInstances();
      const tenantId = `tenant-pg-f4-${randomUUID()}`;
      const tripId = `trip-pg-f4-${randomUUID()}`;
      await seedCompletedCardBenefitTrip(dbA, {
        tenantId,
        orderId: tripId,
        completedAt: "2026-08-10T05:30:00Z",
      });

      const financeId = buildFinanceIdentity(tenantId);
      const [resA, resB] = await Promise.allSettled([
        controllerA.reportTenantSettlementStatementDispute(
          "2026-08",
          { tripId, reason: "PG pool A dispute" },
          tenantId,
          `idem-pg-a-${randomUUID()}`,
          "req-pg-a",
          financeId,
        ),
        controllerB.reportTenantSettlementStatementDispute(
          "2026-08",
          { tripId, reason: "PG pool B dispute" },
          tenantId,
          `idem-pg-b-${randomUUID()}`,
          "req-pg-b",
          financeId,
        ),
      ]);

      const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
      const rejected = [resA, resB].filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toMatchObject({
        status: 409,
        response: {
          error: { code: "SETTLEMENT_STATEMENT_DISPUTE_ALREADY_OPEN" },
        },
      });

      const persisted = await dbA.query<{ issue_id: string; status: string }>(
        `SELECT issue_id, status
           FROM billing.phase1_reconciliation_issues
          WHERE channel_key = 'partner_airport'
            AND COALESCE(record->>'tenantId', '') = $1
            AND COALESCE(record->>'orderId', '') = $2`,
        [tenantId, tripId],
      );
      expect(persisted.rows).toHaveLength(1);
      expect(persisted.rows[0]?.status).toBe("open");

      const totalAudits =
        auditA
          .listAuditLogs()
          .filter(
            (e) => e.actionName === "report_tenant_settlement_statement_dispute",
          ).length +
        auditB
          .listAuditLogs()
          .filter(
            (e) => e.actionName === "report_tenant_settlement_statement_dispute",
          ).length;
      const totalNotices =
        auditA
          .listNotifications()
          .filter(
            (e) => e.channel === "ops_notice" && e.message.includes(tripId),
          ).length +
        auditB
          .listNotifications()
          .filter(
            (e) => e.channel === "ops_notice" && e.message.includes(tripId),
          ).length;
      expect(totalAudits).toBe(1);
      expect(totalNotices).toBe(1);
    });

    it("R2.3 PG dual-connection: coordinates reopen with POST dispute across pools (sequential conflict, concurrent race, and conflict-free reopen)", async () => {
      const { dbA, auditA, auditB, controllerA, controllerB } =
        createDualInstances();
      const platformId = buildPlatformIdentity();

      // 1. Sequential: POST A -> resolve(A) -> POST B (201) -> reopen(A) must reject with 409.
      const tenantSeq = `tenant-pg-r23-seq-${randomUUID()}`;
      const tripSeq = `trip-pg-r23-seq-${randomUUID()}`;
      const financeSeq = buildFinanceIdentity(tenantSeq);
      await seedCompletedCardBenefitTrip(dbA, {
        tenantId: tenantSeq,
        orderId: tripSeq,
        completedAt: "2026-08-11T05:30:00Z",
      });

      const issueA = (
        await controllerA.reportTenantSettlementStatementDispute(
          "2026-08",
          { tripId: tripSeq, reason: "First dispute A" },
          tenantSeq,
          `idem-seq-a-${randomUUID()}`,
          "req-seq-a",
          financeSeq,
        )
      ).data;
      await controllerA.resolveReconciliationIssue(
        issueA.issueId,
        {
          actorId: platformId.actorId!,
          resolutionCode: "sponsor_corrected",
          resolutionSummary: "Closed A",
        },
        platformId,
      );
      const issueB = (
        await controllerB.reportTenantSettlementStatementDispute(
          "2026-08",
          { tripId: tripSeq, reason: "Second dispute B" },
          tenantSeq,
          `idem-seq-b-${randomUUID()}`,
          "req-seq-b",
          financeSeq,
        )
      ).data;
      expect(issueB.issueId).not.toBe(issueA.issueId);

      await expect(
        controllerA.reopenReconciliationIssue(
          issueA.issueId,
          { actorId: platformId.actorId!, reason: "Reopen A while B is active" },
          platformId,
        ),
      ).rejects.toMatchObject({
        status: 409,
        response: {
          error: { code: "SETTLEMENT_STATEMENT_DISPUTE_ALREADY_OPEN" },
        },
      });

      const seqActive = await dbA.query<{ issue_id: string; status: string }>(
        `SELECT issue_id, status
           FROM billing.phase1_reconciliation_issues
          WHERE channel_key = 'partner_airport'
            AND COALESCE(record->>'tenantId', '') = $1
            AND COALESCE(record->>'orderId', '') = $2
            AND status <> 'resolved'`,
        [tenantSeq, tripSeq],
      );
      expect(seqActive.rows).toEqual([
        { issue_id: issueB.issueId, status: "open" },
      ]);
      expect(
        auditA
          .listAuditLogs()
          .filter(
            (e) =>
              e.actionName === "reopen_reconciliation_issue" &&
              e.resourceId === issueA.issueId,
          ),
      ).toHaveLength(0);

      // 2. Concurrent race: resolve(A2) -> reopen(A2) on pool A races POST B2 on pool B.
      const tenantRace = `tenant-pg-r23-race-${randomUUID()}`;
      const tripRace = `trip-pg-r23-race-${randomUUID()}`;
      const financeRace = buildFinanceIdentity(tenantRace);
      await seedCompletedCardBenefitTrip(dbA, {
        tenantId: tenantRace,
        orderId: tripRace,
        completedAt: "2026-08-12T05:30:00Z",
      });
      const issueA2 = (
        await controllerA.reportTenantSettlementStatementDispute(
          "2026-08",
          { tripId: tripRace, reason: "Race initial dispute A2" },
          tenantRace,
          `idem-race-a2-${randomUUID()}`,
          "req-race-a2",
          financeRace,
        )
      ).data;
      await controllerA.resolveReconciliationIssue(
        issueA2.issueId,
        {
          actorId: platformId.actorId!,
          resolutionCode: "sponsor_corrected",
          resolutionSummary: "Closed A2",
        },
        platformId,
      );

      const [reopenRes, postRes] = await Promise.allSettled([
        controllerA.reopenReconciliationIssue(
          issueA2.issueId,
          { actorId: platformId.actorId!, reason: "Concurrent reopen A2" },
          platformId,
        ),
        controllerB.reportTenantSettlementStatementDispute(
          "2026-08",
          { tripId: tripRace, reason: "Concurrent new dispute B2" },
          tenantRace,
          `idem-race-b2-${randomUUID()}`,
          "req-race-b2",
          financeRace,
        ),
      ]);

      const raceFulfilled = [reopenRes, postRes].filter(
        (r) => r.status === "fulfilled",
      );
      const raceRejected = [reopenRes, postRes].filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      expect(raceFulfilled).toHaveLength(1);
      expect(raceRejected).toHaveLength(1);
      expect(raceRejected[0]!.reason).toMatchObject({
        status: 409,
        response: {
          error: { code: "SETTLEMENT_STATEMENT_DISPUTE_ALREADY_OPEN" },
        },
      });

      const raceActive = await dbA.query<{ issue_id: string; status: string }>(
        `SELECT issue_id, status
           FROM billing.phase1_reconciliation_issues
          WHERE channel_key = 'partner_airport'
            AND COALESCE(record->>'tenantId', '') = $1
            AND COALESCE(record->>'orderId', '') = $2
            AND status <> 'resolved'`,
        [tenantRace, tripRace],
      );
      expect(raceActive.rows).toHaveLength(1);
      const raceWinnerAudits =
        auditA
          .listAuditLogs()
          .filter(
            (e) =>
              e.actionName === "reopen_reconciliation_issue" &&
              e.resourceId === issueA2.issueId,
          ).length +
        auditB
          .listAuditLogs()
          .filter(
            (e) =>
              e.actionName === "report_tenant_settlement_statement_dispute" &&
              e.tenantId === tenantRace,
          ).length;
      expect(raceWinnerAudits).toBe(1);

      // 3. Conflict-free reopen on pool B still succeeds when no other dispute is active.
      const tenantOk = `tenant-pg-r23-ok-${randomUUID()}`;
      const tripOk = `trip-pg-r23-ok-${randomUUID()}`;
      const financeOk = buildFinanceIdentity(tenantOk);
      await seedCompletedCardBenefitTrip(dbA, {
        tenantId: tenantOk,
        orderId: tripOk,
        completedAt: "2026-08-13T05:30:00Z",
      });
      const issueA3 = (
        await controllerA.reportTenantSettlementStatementDispute(
          "2026-08",
          { tripId: tripOk, reason: "Conflict-free dispute A3" },
          tenantOk,
          `idem-ok-a3-${randomUUID()}`,
          "req-ok-a3",
          financeOk,
        )
      ).data;
      await controllerA.resolveReconciliationIssue(
        issueA3.issueId,
        {
          actorId: platformId.actorId!,
          resolutionCode: "no_action_required",
          resolutionSummary: "Closed A3",
        },
        platformId,
      );
      const reopenedA3 = (
        await controllerB.reopenReconciliationIssue(
          issueA3.issueId,
          { actorId: platformId.actorId!, reason: "Legitimate reopen A3" },
          platformId,
        )
      ).data;
      expect(reopenedA3.status).toBe("reopened");
      expect(reopenedA3.reopenCount).toBe(1);
    });
  },
);
