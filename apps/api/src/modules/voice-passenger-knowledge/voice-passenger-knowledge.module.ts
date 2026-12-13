import { Module } from "@nestjs/common";

import { DatabaseModule } from "../../common/db";
import { IdempotencyModule } from "../../common/idempotency";

import { PassengerKnowledgeAdminController } from "./passenger-knowledge-admin.controller";
import { PassengerKnowledgeRepository } from "./passenger-knowledge.repository";
import { PassengerKnowledgeRetrievalService } from "./passenger-knowledge-retrieval.service";

/**
 * UV-RAG-001: passenger corpus providers plus admin governance controller
 * (`admin/voice/knowledge`, four-eyes approval, colloquial alias suggestions).
 */
@Module({
  imports: [DatabaseModule, IdempotencyModule],
  controllers: [PassengerKnowledgeAdminController],
  providers: [PassengerKnowledgeRepository, PassengerKnowledgeRetrievalService],
  exports: [PassengerKnowledgeRepository, PassengerKnowledgeRetrievalService],
})
export class VoicePassengerKnowledgeModule {}
