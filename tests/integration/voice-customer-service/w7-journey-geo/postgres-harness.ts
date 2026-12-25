/** Isolated synthetic PG fixture; same official migration baseline as DBQA.
 * Admission/session fixtures use SQL. The vehicle matrix is seeded through
 * its repository. No final receipt is SQL-seeded.
 * Real service-area evaluator, repositories, confirmation and order service. */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { PoolClient } from "pg";
import { GeoService } from "../../../../apps/api/src/modules/geo/geo.service";
import { MockGeoProvider } from "../../../../apps/api/src/modules/geo/mock-geo.provider";
import { VoiceLocationService } from "../../../../apps/api/src/modules/geo/voice-location.service";
import { ServiceAreaService } from "../../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../../apps/api/src/modules/service-product/service-product.service";
import { VehicleEligibilityRepository } from "../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.repository";
import { VehicleEligibilityService } from "../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import type { DatabaseService } from "../../../../apps/api/src/common/db";
import { VoiceBookingDraftService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceBookingRepository } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceSessionRepository } from "../../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceBookingCommandService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceConfirmationService } from "../../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceDomainToolPorts } from "../../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoicePolicyService } from "../../../../apps/api/src/modules/voice-booking/voice-policy.service";
import { PassengerKnowledgeRepository } from "../../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.repository";
import { PassengerKnowledgeRetrievalService } from "../../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-retrieval.service";
import type { PassengerKnowledgeAuditSink } from "../../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-tool";
import { OwnedMobilityRepository } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OpsDispatchEventsService } from "../../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { AuditLogRepository } from "../../../../apps/api/src/modules/audit-notification/audit-log.repository";
import { ComplaintRepository } from "../../../../apps/api/src/modules/complaint/complaint.repository";
import { ComplaintService } from "../../../../apps/api/src/modules/complaint/complaint.service";
import type { PaymentRefundService } from "../../../../apps/api/src/modules/passenger-app/payment/payment-refund.service";

// `tests/` is not under apps/api's package.json, so bare npm specifiers for
// apps/api-only deps must go through a require() scoped there (same reason
// as dbqa-v0147.integration.test.ts in this directory).
const require = createRequire(
  new URL("../../../../apps/api/package.json", import.meta.url),
);
const { Pool } = require("pg") as typeof import("pg");
const { EventEmitter2 } = require("@nestjs/event-emitter") as {
  EventEmitter2: new () => ConstructorParameters<
    typeof OwnedMobilityTaskEventsService
  >[0];
};

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const migration = (name: string) =>
  readFileSync(
    new URL(`../../../../infra/migrations/${name}`, import.meta.url),
    "utf8",
  );

// Same baseline as dbqa-v0147.integration.test.ts: the minimal migration set
// that produces the voice/owned-mobility schema this task's fix touches.
const PRE_V0147_MIGRATIONS = [
  "V0014__feature_flags.sql",
  "V0025__vehicle_eligibility_matrix.sql",
  "V0027__service_product_and_vehicle_eligibility_extensions.sql",
  "V0031__feature_flags_tenant_override_constraint_fix.sql",
  "V0057__runtime_profile_service_product_policy.sql",
  "V0086__voice_persistence_domain_schema.sql",
  "V0087__dispatch_resource_reservations.sql",
  "V0088__voice_runtime_identity_linkage.sql",
  "V0089__owned_order_aggregate_version.sql",
  "V0090__dispatch_assignment_reservation_fence.sql",
  "V0091__dispatch_reservation_commit_invariant.sql",
  "V0092__voice_booking_command_proof.sql",
  "V0093__voice_retention_and_legal_hold.sql",
  "V0106__voice_dialogue_snapshot.sql",
  "V0120__voice_callback_attempt_details.sql",
  "V0121__voice_callback_create_receipt.sql",
  "V0122__voice_contact_role_revision.sql",
  "V0123__complaint_command_identity.sql",
  "V0125__voice_recording_continuation_event.sql",
  "V0146__voice_pbx_admission_stop.sql",
] as const;

async function applyBaseSchemasAndMigrations(
  targetPool: InstanceType<typeof Pool>,
  migrations: readonly string[],
) {
  await targetPool.query(`CREATE SCHEMA ops; CREATE SCHEMA crm; CREATE SCHEMA admin;
    CREATE FUNCTION admin.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;`);
  await targetPool.query(migration("V0011__phase1_runtime_snapshots.sql"));
  const runtimeColumns = migration(
    "V0056__multi_taxi_runtime_compliance_closure.sql",
  );
  await targetPool.query(
    runtimeColumns.slice(
      runtimeColumns.indexOf("ALTER TABLE ops.phase1_owned_orders"),
      runtimeColumns.indexOf("CREATE INDEX"),
    ),
  );
  for (const name of migrations) {
    await targetPool.query(migration(name));
  }
  await targetPool.query(
    "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped'",
  );
}

export function createJourneyHarness(
  shared?: {
    pool: InstanceType<typeof Pool>;
    paymentRefund: PaymentRefundService;
  },
  // Omitted: search_service_knowledge stays unavailable. Passed: it runs the
  // real retrieval over this database's corpus and reports to this sink.
  knowledgeAudit?: PassengerKnowledgeAuditSink,
) {
  const databaseName = `voice_r03_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString });
  let pool: InstanceType<typeof Pool>;
  if (shared) pool = shared.pool;
  let created = false;
  // Matched once (then cleared) against the SQL text sent on the client a
  // caller's `onConfirmed` transaction runs on -- same fault-injection
  // shape as dbqa-v0147.integration.test.ts's `database.connect` proxy.
  let fault: { matches: (sql: string) => boolean; after?: boolean } | undefined;

  const database = {
    isEnabled: () => true,
    query: (sql: string, values?: unknown[]) => pool.query(sql, values),
    withTransaction: async <T>(run: (client: PoolClient) => Promise<T>) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await run(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    connect: async () => {
      const client = await pool.connect();
      return new Proxy(client, {
        get(target, prop) {
          if (prop === "query") {
            return async (sql: string, values?: unknown[]) => {
              const injected = fault?.matches(sql) ? fault : undefined;
              if (injected) fault = undefined;
              if (injected && !injected.after) {
                throw new Error("injected connection loss before write");
              }
              const result = await target.query(sql, values);
              if (injected?.after) {
                throw new Error("injected response loss after write");
              }
              return result;
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as PoolClient;
    },
  } as unknown as DatabaseService;

  const repository = new VoiceBookingRepository(database);
  const sessionRepository = new VoiceSessionRepository(database);
  const orders = new OwnedMobilityRepository(database);
  const emitter = new EventEmitter2();
  const auditService = new AuditNotificationService(new AuditLogRepository());
  const complaints = new ComplaintService(
    auditService,
    new ComplaintRepository(database),
  );
  const taskEvents = new OwnedMobilityTaskEventsService(emitter, database);
  const opsEvents = new OpsDispatchEventsService(emitter, database);
  // Minimal real OwnedMobilityService wiring (SD §7.1/§7.5 recipe proven in
  // tests/integration/unattended-voice-postgres.integration.test.ts's
  // `createDispatchHarness`): tenant/vehicle-eligibility/service-product
  // services are omitted (all `@Optional()`); this suite never exercises
  // quota or candidate-selection paths, only confirm-time tx atomicity and
  // that a committed order enters the dispatch work-item pipeline.
  const service = new OwnedMobilityService(
    { listVehicles: () => [] } as never,
    auditService,
    {
      registerRecordingAttachmentListener: () => undefined,
      registerRecordingStateChangeListener: () => undefined,
    } as never,
    taskEvents,
    opsEvents,
    orders,
    undefined,
    undefined,
    undefined,
    emitter,
  );
  const commands = new VoiceBookingCommandService(
    repository,
    {} as never,
    {} as never,
    {} as never,
  );
  // Both immediate bookings and changes to a reservation go through the
  // ordinary taxi policy. The journey supplies its own resolved stops.
  const runtimeMapping = {
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_realtime",
  } as const;
  const products = new ServiceProductService(auditService);
  for (const code of ["taxi_realtime", "taxi_reservation"] as const) {
    products.createServiceProduct({
      serviceProductType: code,
      displayName: code,
      timing: code === "taxi_realtime" ? "realtime" : "reservation",
      active: true,
      defaultBillingMode: "meter",
    });
    products.upsertRuntimeProfilePolicy({
      runtimeProfileCode: runtimeMapping.runtimeProfileCode,
      serviceProductCode: code,
      active: true,
      effectiveFrom: "2026-01-01T00:00:00.000Z",
    });
  }
  const vehicleMatrix = new VehicleEligibilityRepository(database);
  const vehicleEligibility = new VehicleEligibilityService(
    {} as never,
    auditService,
    vehicleMatrix,
    products,
  );
  const drafts = new VoiceBookingDraftService(
    repository,
    new VoiceLocationService(new GeoService(new MockGeoProvider())),
    new ServiceAreaService(),
    products,
  );
  const confirmation = new VoiceConfirmationService(
    repository,
    {} as never,
    drafts,
  );
  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(repository, {} as never),
    undefined,
    undefined,
    {
      sessions: {} as never,
      sessionRepository,
      contacts: {} as never,
      repository,
      drafts,
      confirmation,
      credential: "test-cred",
      commands,
    },
    undefined,
    knowledgeAudit && {
      retrieval: new PassengerKnowledgeRetrievalService(
        new PassengerKnowledgeRepository(database),
      ),
      policy: new VoicePolicyService(),
      audit: knowledgeAudit,
    },
    {
      ownedMobility: service,
      ownedMobilityRepository: orders,
      products,
      vehicleEligibility,
      vehicleMatrix,
      complaints,
      ...(shared ? { paymentRefund: shared.paymentRefund } : {}),
    },
  );

  async function open() {
    // PaymentPostgresHarness owns its full-migration database and cleanup.
    // Reuse only the service wiring/session fixtures here, never its schema.
    if (shared) return;
    await admin.query(`CREATE DATABASE ${databaseName}`);
    created = true;
    const url = new URL(connectionString!);
    url.pathname = `/${databaseName}`;
    pool = new Pool({
      connectionString: url.toString(),
      options: "-c statement_timeout=15000 -c lock_timeout=5000",
    });
    await applyBaseSchemasAndMigrations(pool, [
      ...PRE_V0147_MIGRATIONS,
      "V0147__voice_continuous_llm_multi_task.sql",
    ]);
    await pool.query(migration("V0036__service_area_geofence_authority.sql"));
    await pool.query(migration("V0145__passenger_knowledge_corpus.sql"));
    // Both ordinary taxi licenses can serve the journey's two products.
    const capabilities = vehicleEligibility.listMatrix();
    for (const { supportedProducts } of capabilities) {
      if (
        supportedProducts.includes("taxi_realtime") &&
        !supportedProducts.includes("taxi_reservation")
      ) {
        supportedProducts.push("taxi_reservation");
      }
    }
    await vehicleMatrix.replaceAll(capabilities);
  }

  async function close() {
    if (pool && !shared) await pool.end();
    if (created && admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    }
    if (admin) await admin.end();
  }

  function place(address: string, lat: number, lng: number) {
    return {
      rawText: address,
      selectedCandidateId: randomUUID(),
      entranceId: null,
      resolutionVersion: "v1",
      validUntil: new Date(Date.now() + 600_000).toISOString(),
      address: {
        address,
        normalizedAddress: address,
        lat,
        lng,
        geocodeConfidence: "exact" as const,
        resolvedAt: new Date().toISOString(),
        coordinateSource: "provider_candidate" as const,
      },
    };
  }

  async function seedSession() {
    fault = undefined;
    const sid = randomUUID();
    const scopeId = randomUUID();
    const callId = `call_${randomUUID()}`;
    const lineId = randomUUID();
    const profileId = randomUUID();
    const brandId = `brand_${scopeId}`;
    await pool.query(
      "INSERT INTO crm.phase1_call_sessions VALUES ($1,'active',now(),now(),$2::jsonb)",
      [callId, JSON.stringify({ callId, callerPhone: "0912345678" })],
    );
    await pool.query(
      `INSERT INTO voice.resource_scope (scope_id,brand_id,granted_by,version,runtime_mapping)
         VALUES ($1,$2,'test',7,$3::jsonb)`,
      [scopeId, brandId, JSON.stringify(runtimeMapping)],
    );
    await pool.query(
      `INSERT INTO voice.line_binding (line_binding_id,provider_account_id,dnis,brand_id,operating_profile_id)
         VALUES ($1,'test-provider',$2,$3,'test')`,
      [lineId, callId, brandId],
    );
    await pool.query(
      "INSERT INTO voice.route_profile (profile_id,version,models,languages) VALUES ($1,1,'{}','[]')",
      [profileId],
    );
    await pool.query(
      `INSERT INTO voice.session (
          voice_session_id,call_id,provider_account_id,provider_call_id,resource_scope_id,
          line_binding_id,route_profile_id,route_profile_version,dialog_state,media_state,
          control_owner,lease_epoch,confirmation_state,last_applied_control_sequence
         ) VALUES ($1,$2,'test-provider',$2,$3,$4,$5,1,'confirming','active','ai',1,'awaiting_answer',1)`,
      [sid, callId, scopeId, lineId, profileId],
    );
    return { sid, scopeId, callId, brandId };
  }

  function makeCtx(
    session: { sid: string; scopeId: string; brandId: string },
    executionRef: string,
  ) {
    return {
      claims: {
        voiceSessionId: session.sid,
        resourceScopeId: session.scopeId,
        lineBindingId: "line_1",
        routeProfileId: "route_1",
        routeProfileVersion: 1,
        leaseEpoch: 1,
        servicePrincipalId: "ai-principal-r03",
        audience: "voice-tool-gateway",
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      } as never,
      trustedContext: {
        voiceSessionId: session.sid,
        executionRef,
        turnId: "turn_1",
        leaseEpoch: 1,
        sourceUtteranceRefs: ["utt_1"],
        inputEpoch: 0,
        lastProcessedInputSequence: 1,
        sessionVersion: 1,
        providerConnectionGeneration: 1,
      } as never,
      authorizedOrderIds: [] as string[],
      verifiedCallScope: {
        lineBindingId: "line_1",
        resourceScope: { brandId: session.brandId, runtimeMapping },
      },
      signal: new AbortController().signal,
    };
  }

  async function counts(intentId: string) {
    const result = await pool.query<{
      orders: number;
      links: number;
      receipts: number;
      audits: number;
    }>(
      `SELECT
          (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE voice_intent_id=$1) AS orders,
          (SELECT count(*)::int FROM voice.call_resource_link WHERE intent_id=$1) AS links,
          (SELECT count(*)::int FROM voice.command_receipt WHERE intent_id=$1) AS receipts,
          (SELECT count(*)::int FROM voice.booking_audit_intent a JOIN voice.command_receipt r USING(command_id) WHERE r.intent_id=$1) AS audits`,
      [intentId],
    );
    return result.rows[0]!;
  }

  return {
    open,
    close,
    repository,
    sessionRepository,
    orders,
    service,
    confirmation,
    ports,
    seedSession,
    makeCtx,
    place,
    counts,
    read: () => pool,
    database,
    complaints,
    // Transport fault only, on the real confirmation transaction's client.
    // A rejected query still runs the production rollback path; no successful
    // order/receipt or compensation state is fabricated by the fixture.
    failNextConfirmationWrite(fragment: string) {
      if (fault) throw new Error("A confirmation fault is already armed");
      fault = { matches: (sql) => sql.includes(fragment) };
    },
  };
}
