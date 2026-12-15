import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../common/db";
import { IdempotencyModule } from "../../common/idempotency";
import { AuditLogRepository } from "../audit-notification/audit-log.repository";
import { SubsidyRuleController } from "./subsidy-rule.controller";
import { SubsidyRuleRepository } from "./subsidy-rule.repository";

@Module({
  imports: [DatabaseModule, IdempotencyModule],
  controllers: [SubsidyRuleController],
  providers: [SubsidyRuleRepository, AuditLogRepository],
})
export class SubsidyRuleModule {}
