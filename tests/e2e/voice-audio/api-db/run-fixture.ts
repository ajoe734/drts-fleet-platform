import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { OpsDispatchEventsService } from "../../../../apps/api/src/common/ops-dispatch-events.service";
import { DriverProfileService } from "../../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { RegulatoryRegistryRepository } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { ServiceAreaRepository } from "../../../../apps/api/src/modules/service-area/service-area.repository";
import { ServiceAreaService } from "../../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductRepository } from "../../../../apps/api/src/modules/service-product/service-product.repository";
import { ServiceProductService } from "../../../../apps/api/src/modules/service-product/service-product.service";
import type { VoiceRecordingEligibilityPolicy } from "../../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import { VoicePolicyService } from "../../../../apps/api/src/modules/voice-booking/voice-policy.service";
import type { VoiceAudioDatabaseRun } from "./postgres-run";

export type VoiceAudioSyntheticRecording = Pick<
  VoiceRecordingEligibilityPolicy,
  | "consentEvidenceRef"
  | "disclosureTextVersion"
  | "noticeAudio"
  | "pairedDisclosureAudio"
> & {
  /** Optional provider account override (for example, `"spike-endpoint"`). */
  providerAccountId?: string;
};

export interface VoiceAudioSeedOptions {
  /** Internal, isolated test dialplan only. No public line or trunk. */
  isolatedDnis?: string;
  /** Override the seeded line binding's provider account (for example, `"spike-endpoint"`). */
  providerAccountId?: string;
}

/** Synthetic fixture inputs. API and worker processes own all lifecycle outputs. */
export async function seedVoiceAudioRun(
  run: VoiceAudioDatabaseRun,
  syntheticRecording?: VoiceAudioSyntheticRecording,
  options?: VoiceAudioSeedOptions,
) {
  if (
    syntheticRecording?.providerAccountId !== undefined &&
    options?.providerAccountId !== undefined &&
    syntheticRecording.providerAccountId !== options.providerAccountId
  ) {
    throw new Error(
      "Conflicting providerAccountId in voice audio seed options",
    );
  }
  const explicitProvider =
    options?.providerAccountId ?? syntheticRecording?.providerAccountId;
  if (
    explicitProvider !== undefined &&
    (typeof explicitProvider !== "string" ||
      explicitProvider.length === 0 ||
      explicitProvider.trim() !== explicitProvider ||
      /\s/.test(explicitProvider))
  ) {
    throw new Error("Invalid providerAccountId for voice audio fixture");
  }
  const isolatedDnis = options?.isolatedDnis;
  if (
    isolatedDnis !== undefined &&
    (explicitProvider !== "spike-endpoint" ||
      !syntheticRecording ||
      typeof isolatedDnis !== "string" ||
      !/^700[1-9]\d{31,38}$/u.test(isolatedDnis))
  ) {
    throw new Error("Invalid isolated spike DNIS");
  }
  if (syntheticRecording) {
    if (
      typeof syntheticRecording.consentEvidenceRef !== "string" ||
      syntheticRecording.consentEvidenceRef.trim().length === 0 ||
      typeof syntheticRecording.disclosureTextVersion !== "string" ||
      syntheticRecording.disclosureTextVersion.trim().length === 0
    ) {
      throw new Error("Incomplete synthetic recording policy");
    }
  }

  const { database, runId } = run;
  const suffix = runId.replaceAll("-", "");
  const { rows } = await database.query<{ name: string }>(
    "SELECT current_database() AS name",
  );
  if (
    !/^[0-9a-f]{32}$/.test(suffix) ||
    rows[0]?.name !== `voice_audio_${suffix}`
  ) {
    throw new Error("Voice audio fixture refused an unrelated database");
  }

  const tenantId = randomUUID();
  const fixture = {
    runId,
    tenantId,
    // The formal late-tool discard audit uses resourceScopeId as its tenant FK.
    scopeId: tenantId,
    brandId: `voice-audio-${suffix}`,
    providerAccountId: explicitProvider ?? `audio-pbx-${suffix}`,
    // A synthetic, per-run internal extension (never routed to a trunk).
    dnis: isolatedDnis ?? `700${BigInt(`0x${suffix}`).toString(10)}`,
    routeProfileId: randomUUID(),
    routeProfileVersion: 1,
    queueId: `queue-${suffix}`,
    areaCode: `AUDIO_${suffix.toUpperCase()}`,
    driverId: `audio-driver-${suffix}`,
    vehicleId: `audio-vehicle-${suffix}`,
    agentId: `audio-agent-${suffix}`,
    agentEndpoint: `audio_agent_${suffix}`,
    // The product queue service uses its default logical target for native
    // handoff. That queue resides inside this run's private database.
    handoffQueueTarget: "ops-default-queue",
    pickup: { lat: 24.92, lng: 121.23 },
    dropoff: { lat: 24.921, lng: 121.231 },
  };
  const audit = new AuditNotificationService();
  const areas = new ServiceAreaService(
    new ServiceAreaRepository(database),
    audit,
  );
  const registry = new RegulatoryRegistryRepository(database);
  // Reuse the production demo DTOs as templates for regulatory input records.
  // The templates are in-memory. Only the newly-namespaced supply pair is persisted.
  const templates = new RegulatoryRegistryService(
    new OpsDispatchEventsService(new EventEmitter() as never),
    audit,
    new DriverProfileService(audit),
  );
  const [pair] = templates.listSupplyPairs();
  const vehicle = templates
    .listVehicles()
    .find((row) => row.vehicleId === pair?.vehicleId);
  const driver = templates
    .listDrivers()
    .find((row) => row.driverId === pair?.driverId);
  const contract = templates
    .listContracts()
    .find((row) => row.vehicleId === pair?.vehicleId);
  const policy = templates
    .listPolicies()
    .find((row) => row.vehicleId === pair?.vehicleId);
  const exclusivity = templates
    .listExclusivities()
    .find((row) => row.vehicleId === pair?.vehicleId);
  if (!pair || !vehicle || !driver || !contract || !policy || !exclusivity) {
    throw new Error("Voice audio supply template is incomplete");
  }
  const now = new Date();
  const started = new Date(now.getTime() - 60_000).toISOString();
  const expires = new Date(now.getTime() + 86_400_000).toISOString();
  const context = { actorId: fixture.brandId, actorType: "system" as const };

  return database.withTransaction(async (tx) => {
    // For voice bookings the product's authority is resource scope and brand,
    // including for ordinary taxi orders whose product tenantId is null.
    await tx.query(
      `INSERT INTO core.tenants (tenant_id, tenant_code, tenant_name, tenant_type, brand_name)
       VALUES ($1, $2, 'Synthetic Voice Audio', 'operator', $3)`,
      [fixture.tenantId, fixture.brandId, fixture.brandId],
    );
    await tx.query(
      `INSERT INTO voice.resource_scope (scope_id, brand_id, granted_by, runtime_mapping)
       VALUES ($1, $2, 'voice-audio-fixture', $3::jsonb)`,
      [
        fixture.scopeId,
        fixture.brandId,
        JSON.stringify({
          runtimeProfileCode: "ordinary_taxi",
          serviceProductCode: "taxi_realtime",
        }),
      ],
    );
    const governance = new VoicePolicyService(undefined, database);
    const line = await governance.upsertLineBindingDurable(tx, {
      providerAccountId: fixture.providerAccountId,
      dnis: fixture.dnis,
      brandId: fixture.brandId,
      operatingProfileId: "ordinary_taxi",
      queueId: fixture.queueId,
    });
    await governance.publishRouteProfileDurable(tx, {
      profileId: fixture.routeProfileId,
      version: fixture.routeProfileVersion,
      models: {},
      languages: ["cmn-TW"],
      retryPolicy: {},
      capabilities: {},
      humanFallback: {},
      recordingPolicy: syntheticRecording
        ? {
            consentEvidenceRef: syntheticRecording.consentEvidenceRef,
            disclosureTextVersion: syntheticRecording.disclosureTextVersion,
            ...(syntheticRecording.noticeAudio !== undefined && {
              noticeAudio: syntheticRecording.noticeAudio,
            }),
            ...(syntheticRecording.pairedDisclosureAudio !== undefined && {
              pairedDisclosureAudio: syntheticRecording.pairedDisclosureAudio,
            }),
            enabled: true,
            effectiveFrom: started,
            expiresAt: expires,
            scope: {
              brandIds: [fixture.brandId],
              providerAccountIds: [fixture.providerAccountId],
              lineBindingIds: [line.lineBindingId],
            },
          }
        : {},
    });
    const { record: area } = await areas.createServiceArea(
      {
        areaCode: fixture.areaCode,
        displayName: "Synthetic Voice Audio",
        geometry: {
          type: "circle",
          center: fixture.pickup,
          radiusMeters: 1_000,
        },
        serviceProductTypes: ["taxi_realtime", "taxi_reservation"],
        effectiveFrom: started,
      },
      context,
    );
    await areas.publishServiceArea(area.serviceAreaId, {}, context);

    await registry.persistChangesWithExecutor(tx, {
      vehicles: [
        {
          ...vehicle,
          vehicleId: fixture.vehicleId,
          plateNo: `SIM-${suffix.slice(0, 8).toUpperCase()}`,
          operatingArea: fixture.areaCode,
          updatedAt: now.toISOString(),
        },
      ],
      drivers: [
        {
          ...driver,
          driverId: fixture.driverId,
          name: "Synthetic Driver",
          licenseExpiry: expires,
          professionalDriverLicenseExpiry: expires,
          taxiDriverRegistrationExpiry: expires,
          updatedAt: now.toISOString(),
        },
      ],
      supplyPairs: [
        { ...pair, driverId: fixture.driverId, vehicleId: fixture.vehicleId },
      ],
      contracts: [
        {
          ...contract,
          contractId: `contract-${suffix}`,
          partnerId: fixture.brandId,
          vehicleId: fixture.vehicleId,
          operatingAreaId: fixture.areaCode,
          startAt: started,
          endAt: expires,
        },
      ],
      policies: [
        {
          ...policy,
          policyId: `policy-${suffix}`,
          policyNo: `SIM-${suffix}`,
          vehicleId: fixture.vehicleId,
          startAt: started,
          endAt: expires,
        },
      ],
      exclusivities: [
        {
          ...exclusivity,
          vehicleId: fixture.vehicleId,
          declarationFileId: `file-${suffix}`,
          exclusiveOperatorId: fixture.brandId,
          exclusiveProviderName: "Synthetic Voice Audio",
          effectiveStart: started,
          effectiveEnd: expires,
        },
      ],
    });
    await registry.upsertDriverLocation({
      driverId: fixture.driverId,
      ...fixture.pickup,
      accuracyM: 5,
      recordedAt: now.toISOString(),
    });
    const products = new ServiceProductService(
      audit,
      new ServiceProductRepository(database),
    );
    for (const [serviceProductType, timing] of [
      ["taxi_realtime", "realtime"],
      ["taxi_reservation", "reservation"],
    ] as const) {
      await products.createServiceProduct({
        serviceProductType,
        displayName: serviceProductType,
        timing,
        active: true,
        defaultBillingMode: "meter",
      });
      await products.upsertRuntimeProfilePolicy({
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: serviceProductType,
        active: true,
        effectiveFrom: started,
        effectiveUntil: null,
      });
    }
    await governance.setKillSwitchDurable(tx, {
      scope: "global",
      active: false,
      reason: "Approved isolated voice audio fixture",
      actorId: fixture.brandId,
    });

    return {
      ...fixture,
      lineBindingId: line.lineBindingId,
      serviceAreaId: area.serviceAreaId,
    };
  });
}

export type VoiceAudioFixture = Awaited<ReturnType<typeof seedVoiceAudioRun>>;
