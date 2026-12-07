import { Module } from "@nestjs/common";

import { DatabaseModule } from "../../common/db";

import { PassengerKnowledgeAdminController } from "./passenger-knowledge-admin.controller";
import { PassengerKnowledgeRepository } from "./passenger-knowledge.repository";
import { PassengerKnowledgeRetrievalService } from "./passenger-knowledge-retrieval.service";

/**
 * UV-RAG-001: free-standing providers for the passenger corpus, following
 * the UV-EXEC-003 `VoiceBookingRepository` convention of landing a new
 * domain's repository/service ahead of any controller or RAG-tool wiring
 * (that wiring is UV-EXEC-012/UV-EXEC-024, tracked in `aligns_with`).
 */
@Module({
  imports: [DatabaseModule],
  controllers: [PassengerKnowledgeAdminController],
  providers: [PassengerKnowledgeRepository, PassengerKnowledgeRetrievalService],
  exports: [PassengerKnowledgeRepository, PassengerKnowledgeRetrievalService],
})
export class VoicePassengerKnowledgeModule {}
