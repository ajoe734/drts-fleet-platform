import { PLATFORM_CURRENCY } from "@drts/contracts";
import { Injectable, Logger, Optional } from "@nestjs/common";

import type {
  DriverFleetAffiliationRecord,
  FleetPartnerRecord,
  FleetPartnerRevenueShareRuleRecord,
  FleetPartnerStatementRecord,
} from "@drts/contracts";
import type { QueryResult, QueryResultRow } from "pg";

import { DatabaseService } from "../../common/db";
import { statementDecisionLockKey } from "./fleet-statement-decision.repository";

type JsonRecordRow = {
  record: unknown;
};

type FleetPartnerStatementRow = JsonRecordRow & {
  sponsor_funded_trip_count?: number | null;
  sponsor_funded_gross_earning_basis_amount_minor?: number | string | null;
  sponsor_funded_gross_earning_basis_currency?: string | null;
  sponsor_funded_share_amount_amount_minor?: number | string | null;
  sponsor_funded_share_amount_currency?: string | null;
  reimbursement_amount_amount_minor?: number | string | null;
  reimbursement_amount_currency?: string | null;
};

export type FleetPartnerState = {
  fleetPartners: FleetPartnerRecord[];
  driverAffiliations: DriverFleetAffiliationRecord[];
  revenueShareRules: FleetPartnerRevenueShareRuleRecord[];
  statements: FleetPartnerStatementRecord[];
};

export type PersistFleetPartnerChanges = {
  fleetPartners?: readonly FleetPartnerRecord[];
  driverAffiliations?: readonly DriverFleetAffiliationRecord[];
  revenueShareRules?: readonly FleetPartnerRevenueShareRuleRecord[];
  statements?: readonly FleetPartnerStatementRecord[];
};

type Queryable = {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<T>>;
};

export type FleetPartnerQueryExecutor = Queryable;

export async function upsertDriverFleetAffiliation(
  executor: FleetPartnerQueryExecutor,
  affiliation: DriverFleetAffiliationRecord,
): Promise<void> {
  await executor.query(
    `
      INSERT INTO admin.phase1_driver_fleet_affiliations (
        affiliation_id,
        fleet_partner_id,
        driver_id,
        affiliation_type,
        effective_from,
        effective_until,
        updated_at,
        record
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8::jsonb
      )
      ON CONFLICT (affiliation_id) DO UPDATE SET
        fleet_partner_id = EXCLUDED.fleet_partner_id,
        driver_id = EXCLUDED.driver_id,
        affiliation_type = EXCLUDED.affiliation_type,
        effective_from = EXCLUDED.effective_from,
        effective_until = EXCLUDED.effective_until,
        updated_at = EXCLUDED.updated_at,
        record = EXCLUDED.record
    `,
    [
      affiliation.affiliationId,
      affiliation.fleetPartnerId,
      affiliation.driverId,
      affiliation.affiliationType,
      affiliation.effectiveFrom,
      affiliation.effectiveUntil,
      new Date().toISOString(),
      JSON.stringify(affiliation),
    ],
  );
}

@Injectable()
export class FleetPartnerRepository {
  private readonly logger = new Logger(FleetPartnerRepository.name);

  constructor(@Optional() private readonly databaseService?: DatabaseService) {}

  isEnabled() {
    return this.databaseService?.isEnabled() ?? false;
  }

  async findFleetPartnerById(
    fleetPartnerId: string,
  ): Promise<FleetPartnerRecord | null> {
    if (!this.isEnabled()) return null;
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM admin.phase1_fleet_partners
       WHERE fleet_partner_id = $1`,
      [fleetPartnerId],
    );
    return result.rows[0]
      ? this.parseRecord<FleetPartnerRecord>(
          result.rows[0].record,
          "admin.phase1_fleet_partners",
        )
      : null;
  }

  async loadFleetPartners(): Promise<FleetPartnerRecord[]> {
    if (!this.isEnabled()) return [];
    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        SELECT record
        FROM admin.phase1_fleet_partners
        ORDER BY updated_at DESC
      `,
    );
    return result.rows.map((row) =>
      this.parseRecord<FleetPartnerRecord>(
        row.record,
        "admin.phase1_fleet_partners",
      ),
    );
  }

  async loadDriverAffiliations(): Promise<DriverFleetAffiliationRecord[]> {
    if (!this.isEnabled()) return [];
    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        SELECT record
        FROM admin.phase1_driver_fleet_affiliations
        ORDER BY updated_at DESC
      `,
    );
    return result.rows.map((row) =>
      this.parseRecord<DriverFleetAffiliationRecord>(
        row.record,
        "admin.phase1_driver_fleet_affiliations",
      ),
    );
  }

  async loadRevenueShareRules(): Promise<FleetPartnerRevenueShareRuleRecord[]> {
    if (!this.isEnabled()) return [];
    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        SELECT record
        FROM billing.phase1_fleet_partner_revenue_share_rules
        ORDER BY updated_at DESC
      `,
    );
    return result.rows.map((row) =>
      this.parseRecord<FleetPartnerRevenueShareRuleRecord>(
        row.record,
        "billing.phase1_fleet_partner_revenue_share_rules",
      ),
    );
  }

  async findActiveFleetPartnerById(
    fleetPartnerId: string,
  ): Promise<FleetPartnerRecord | null> {
    if (!this.isEnabled()) return null;
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM admin.phase1_fleet_partners
       WHERE fleet_partner_id = $1 AND active = true`,
      [fleetPartnerId],
    );
    return result.rows[0]
      ? this.parseRecord<FleetPartnerRecord>(
          result.rows[0].record,
          "admin.phase1_fleet_partners",
        )
      : null;
  }

  /** An absent or ambiguous explicit mapping cannot identify a receipt issuer. */
  async findReceiptOperatorName(operatorId: string): Promise<string | null> {
    const partners = await this.findReceiptOperatorFleets(operatorId);
    if (partners.length !== 1) return null;
    const record = partners[0]!;
    return typeof record.legalName === "string" && record.legalName.trim()
      ? record.legalName.trim()
      : null;
  }

  async findReceiptOperatorFleets(
    operatorId: string,
  ): Promise<FleetPartnerRecord[]> {
    if (!this.isEnabled() || !operatorId) return [];
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM admin.phase1_fleet_partners
       WHERE record->'multiTaxiOperatorIds' @> $1::jsonb LIMIT 2`,
      [JSON.stringify([operatorId])],
    );
    return result.rows.map((row) =>
      this.parseRecord<FleetPartnerRecord>(
        row.record,
        "admin.phase1_fleet_partners",
      ),
    );
  }

  async loadState(): Promise<FleetPartnerState> {
    if (!this.isEnabled()) {
      return {
        fleetPartners: [],
        driverAffiliations: [],
        revenueShareRules: [],
        statements: [],
      };
    }

    const [partnersResult, affiliationsResult, rulesResult, statementsResult] =
      await Promise.all([
        this.databaseService!.query<JsonRecordRow>(
          `
            SELECT record
            FROM admin.phase1_fleet_partners
            ORDER BY updated_at DESC
          `,
        ),
        this.databaseService!.query<JsonRecordRow>(
          `
            SELECT record
            FROM admin.phase1_driver_fleet_affiliations
            ORDER BY updated_at DESC
          `,
        ),
        this.databaseService!.query<JsonRecordRow>(
          `
            SELECT record
            FROM billing.phase1_fleet_partner_revenue_share_rules
            ORDER BY updated_at DESC
          `,
        ),
        this.databaseService!.query<FleetPartnerStatementRow>(
          `
            SELECT
              sponsor_funded_trip_count,
              sponsor_funded_gross_earning_basis_amount_minor,
              sponsor_funded_gross_earning_basis_currency,
              sponsor_funded_share_amount_amount_minor,
              sponsor_funded_share_amount_currency,
              reimbursement_amount_amount_minor,
              reimbursement_amount_currency,
              record
            FROM billing.phase1_fleet_partner_statements
            ORDER BY updated_at DESC, created_at DESC
          `,
        ),
      ]);

    return {
      fleetPartners: partnersResult.rows.map((row) =>
        this.parseRecord<FleetPartnerRecord>(
          row.record,
          "admin.phase1_fleet_partners",
        ),
      ),
      driverAffiliations: affiliationsResult.rows.map((row) =>
        this.parseRecord<DriverFleetAffiliationRecord>(
          row.record,
          "admin.phase1_driver_fleet_affiliations",
        ),
      ),
      revenueShareRules: rulesResult.rows.map((row) =>
        this.parseRecord<FleetPartnerRevenueShareRuleRecord>(
          row.record,
          "billing.phase1_fleet_partner_revenue_share_rules",
        ),
      ),
      statements: statementsResult.rows.map((row) =>
        this.parseStatementRecord(row),
      ),
    };
  }

  async loadStatements(
    fleetPartnerId: string,
    periodMonth?: string,
  ): Promise<FleetPartnerStatementRecord[]> {
    if (!this.isEnabled()) return [];
    const result = await this.databaseService!.query<FleetPartnerStatementRow>(
      `SELECT * FROM billing.phase1_fleet_partner_statements
       WHERE fleet_partner_id = $1 AND ($2::text IS NULL OR period_month = $2)
       ORDER BY period_month DESC`,
      [fleetPartnerId, periodMonth ?? null],
    );
    return result.rows.map((row) => this.parseStatementRecord(row));
  }

  async persistChanges(changes: PersistFleetPartnerChanges) {
    if (!this.isEnabled()) {
      return;
    }

    const writes: Promise<unknown>[] = [];

    for (const partner of changes.fleetPartners ?? []) {
      writes.push(
        this.databaseService!.query(
          `
            INSERT INTO admin.phase1_fleet_partners (
              fleet_partner_id,
              active,
              partnership_type,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5::jsonb
            )
            ON CONFLICT (fleet_partner_id) DO UPDATE SET
              active = EXCLUDED.active,
              partnership_type = EXCLUDED.partnership_type,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            partner.fleetPartnerId,
            partner.active,
            partner.partnershipType,
            new Date().toISOString(),
            JSON.stringify(partner),
          ],
        ),
      );
    }

    for (const affiliation of changes.driverAffiliations ?? []) {
      writes.push(
        upsertDriverFleetAffiliation(this.databaseService!, affiliation),
      );
    }

    for (const rule of changes.revenueShareRules ?? []) {
      writes.push(
        this.databaseService!.query(
          `
            INSERT INTO billing.phase1_fleet_partner_revenue_share_rules (
              rule_id,
              fleet_partner_id,
              applies_to,
              formula,
              effective_from,
              effective_until,
              updated_at,
              record
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8::jsonb
            )
            ON CONFLICT (rule_id) DO UPDATE SET
              fleet_partner_id = EXCLUDED.fleet_partner_id,
              applies_to = EXCLUDED.applies_to,
              formula = EXCLUDED.formula,
              effective_from = EXCLUDED.effective_from,
              effective_until = EXCLUDED.effective_until,
              updated_at = EXCLUDED.updated_at,
              record = EXCLUDED.record
          `,
          [
            rule.ruleId,
            rule.fleetPartnerId,
            rule.appliesTo,
            rule.formula,
            rule.effectiveFrom,
            rule.effectiveUntil ?? null,
            new Date().toISOString(),
            JSON.stringify(rule),
          ],
        ),
      );
    }

    for (const statement of changes.statements ?? []) {
      writes.push(this.upsertStatement(this.databaseService!, statement));
    }

    await Promise.all(writes);
  }

  async replaceStatementsForPeriodMonth(
    periodMonth: string,
    statements: readonly FleetPartnerStatementRecord[],
    fleetPartnerId?: string,
  ) {
    if (!this.isEnabled()) {
      return;
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query<{ statement_id: string }>(
        `SELECT statement_id FROM billing.phase1_fleet_partner_statements
         WHERE period_month = $1 AND ($2::text IS NULL OR fleet_partner_id = $2)`,
        [periodMonth, fleetPartnerId ?? null],
      );
      const statementIds = [
        ...new Set([
          ...existing.rows.map((row) => row.statement_id),
          ...statements.map((statement) => statement.statementId),
        ]),
      ].sort();
      for (const statementId of statementIds) {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [statementDecisionLockKey(statementId)],
        );
      }
      const payoutRows = await client.query<{
        statement_id: string;
        payout_status: string;
      }>(
        `SELECT statement_id, payout_status FROM billing.phase1_fleet_partner_statements
         WHERE period_month = $1 AND ($2::text IS NULL OR fleet_partner_id = $2) FOR UPDATE`,
        [periodMonth, fleetPartnerId ?? null],
      );
      const paidIds = new Set(
        payoutRows.rows
          .filter((row) => row.payout_status === "paid")
          .map((row) => row.statement_id),
      );
      await this.deleteStatementsForPeriodMonth(
        client,
        periodMonth,
        fleetPartnerId,
      );
      for (const statement of statements) {
        await this.upsertStatement(
          client,
          paidIds.has(statement.statementId)
            ? { ...statement, payoutStatus: "paid" }
            : statement,
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore rollback failures and surface the original error.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async deleteRevenueShareRule(ruleId: string) {
    if (!this.isEnabled()) {
      return;
    }

    await this.databaseService!.query(
      `
        DELETE FROM billing.phase1_fleet_partner_revenue_share_rules
        WHERE rule_id = $1
      `,
      [ruleId],
    );
  }

  reportPersistenceFailure(error: unknown, context: string) {
    const detail = error instanceof Error ? error.message : String(error);
    this.logger.warn(
      `Fleet-partner persistence skipped during ${context}: ${detail}`,
    );
  }

  private parseRecord<T>(record: unknown, source: string): T {
    if (!record || typeof record !== "object") {
      throw new Error(`Invalid persisted record loaded from ${source}`);
    }

    return record as T;
  }

  private async deleteStatementsForPeriodMonth(
    queryable: Queryable,
    periodMonth: string,
    fleetPartnerId?: string,
  ) {
    if (fleetPartnerId) {
      await queryable.query(
        `
          DELETE FROM billing.phase1_fleet_partner_statements
          WHERE period_month = $1
            AND fleet_partner_id = $2
            AND payout_status <> 'paid'
        `,
        [periodMonth, fleetPartnerId],
      );
      return;
    }

    await queryable.query(
      `
        DELETE FROM billing.phase1_fleet_partner_statements
        WHERE period_month = $1 AND payout_status <> 'paid'
      `,
      [periodMonth],
    );
  }

  private upsertStatement(
    queryable: Queryable,
    statement: FleetPartnerStatementRecord,
  ) {
    return queryable.query(
      `
        INSERT INTO billing.phase1_fleet_partner_statements (
          statement_id,
          fleet_partner_id,
          period_month,
          payout_status,
          sponsor_funded_trip_count,
          sponsor_funded_gross_earning_basis_amount_minor,
          sponsor_funded_gross_earning_basis_currency,
          sponsor_funded_share_amount_amount_minor,
          sponsor_funded_share_amount_currency,
          reimbursement_amount_amount_minor,
          reimbursement_amount_currency,
          created_at,
          updated_at,
          record
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb
        )
        ON CONFLICT (statement_id) DO UPDATE SET
          fleet_partner_id = EXCLUDED.fleet_partner_id,
          period_month = EXCLUDED.period_month,
          payout_status = EXCLUDED.payout_status,
          sponsor_funded_trip_count = EXCLUDED.sponsor_funded_trip_count,
          sponsor_funded_gross_earning_basis_amount_minor = EXCLUDED.sponsor_funded_gross_earning_basis_amount_minor,
          sponsor_funded_gross_earning_basis_currency = EXCLUDED.sponsor_funded_gross_earning_basis_currency,
          sponsor_funded_share_amount_amount_minor = EXCLUDED.sponsor_funded_share_amount_amount_minor,
          sponsor_funded_share_amount_currency = EXCLUDED.sponsor_funded_share_amount_currency,
          reimbursement_amount_amount_minor = EXCLUDED.reimbursement_amount_amount_minor,
          reimbursement_amount_currency = EXCLUDED.reimbursement_amount_currency,
          created_at = EXCLUDED.created_at,
          updated_at = EXCLUDED.updated_at,
          record = EXCLUDED.record
      `,
      [
        statement.statementId,
        statement.fleetPartnerId,
        statement.periodMonth,
        statement.payoutStatus,
        statement.sponsorFundedTripCount,
        statement.sponsorFundedGrossEarningBasis.amountMinor,
        statement.sponsorFundedGrossEarningBasis.currency,
        statement.sponsorFundedShareAmount.amountMinor,
        statement.sponsorFundedShareAmount.currency,
        statement.reimbursementAmount.amountMinor,
        statement.reimbursementAmount.currency,
        statement.createdAt,
        statement.updatedAt,
        JSON.stringify(statement),
      ],
    );
  }

  private parseStatementRecord(
    row: FleetPartnerStatementRow,
  ): FleetPartnerStatementRecord {
    const statement = this.parseRecord<FleetPartnerStatementRecord>(
      row.record,
      "billing.phase1_fleet_partner_statements",
    );

    return {
      ...statement,
      sponsorFundedTripCount:
        row.sponsor_funded_trip_count ?? statement.sponsorFundedTripCount ?? 0,
      sponsorFundedGrossEarningBasis: this.resolveMoney(
        row.sponsor_funded_gross_earning_basis_amount_minor,
        row.sponsor_funded_gross_earning_basis_currency,
        statement.sponsorFundedGrossEarningBasis,
      ),
      sponsorFundedShareAmount: this.resolveMoney(
        row.sponsor_funded_share_amount_amount_minor,
        row.sponsor_funded_share_amount_currency,
        statement.sponsorFundedShareAmount,
      ),
      reimbursementAmount: this.resolveMoney(
        row.reimbursement_amount_amount_minor,
        row.reimbursement_amount_currency,
        statement.reimbursementAmount,
      ),
    };
  }

  private resolveMoney(
    amountMinor: number | string | null | undefined,
    currency: string | null | undefined,
    fallback: FleetPartnerStatementRecord["shareAmount"] | undefined,
  ) {
    if (amountMinor !== null && amountMinor !== undefined && currency) {
      return {
        amountMinor: Number(amountMinor),
        currency,
      };
    }
    return fallback ?? { amountMinor: 0, currency: PLATFORM_CURRENCY };
  }
}
