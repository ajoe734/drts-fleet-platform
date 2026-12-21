import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { RocOperationsController } from "../../../apps/api/src/modules/roc-operations/roc-operations.controller";
import { RocOperationsService } from "../../../apps/api/src/modules/roc-operations/roc-operations.service";
import { SafetyOperatorService } from "../../../apps/api/src/modules/safety-operator/safety-operator.service";
import { TeslaIntegrationService } from "../../../apps/api/src/modules/tesla-integration/tesla-integration.service";
import { VehicleEvidenceService } from "../../../apps/api/src/modules/vehicle-evidence/vehicle-evidence.service";
import { supportsRocEvidenceClaim } from "../../../apps/roc-console-web/lib/roc-evidence-boundary";

const apiRequire = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { EventEmitter2 } = apiRequire("@nestjs/event-emitter");
const vehicleId = "veh-demo-001";
const recorder = {
  recorderId: "recorder-sim",
  vehicleId,
  vendorCode: "mock_recorder",
  deviceId: "device-sim",
  firmwareVersion: "1.0",
};

it.each(["public_mock", "fleet_api"] as const)(
  "keeps %s telemetry and healthy mock recorder reads in the ROC sandbox",
  async (mode) => {
    const audit = new AuditNotificationService();
    const registry = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter2()),
      audit,
      new DriverProfileService(audit),
    );
    const tesla = new TeslaIntegrationService(undefined, registry);
    tesla.beginOAuth({
      businessAccountId: "biz-seed-001",
      region: "north_america",
      authorizationCode: "offline-test",
    });
    const [vehicle] = tesla.discoverVehicles();
    if (!vehicle) {
      throw new Error("No Tesla vehicle discovered for biz-seed-001");
    }
    tesla.bindVehicle({ vehicleId, vin: vehicle.vin });
    const location = { lat: 25.04, lng: 121.53 };
    const telemetry = tesla.configureTelemetry({
      vehicleId,
      mode,
      mockLocation: location,
      sampleIntervalSec: 30,
    });
    expect(telemetry.mode).toBe(mode);
    expect(tesla.getPublicTelemetrySample(vehicleId).sampleId).toBe(
      telemetry.lastPublicSampleId,
    );

    const evidence = new VehicleEvidenceService();
    evidence.registerRecorder(recorder);
    const artifacts = await evidence.captureEvidenceWindow(
      recorder.recorderId,
      {
        vehicleId,
        windowStart: "2026-12-20T01:00:00Z",
        windowEnd: "2026-12-20T01:00:30Z",
      },
    );
    expect(artifacts.map((item) => item.artifactType)).toEqual([
      "video_clip",
      "telemetry_export",
    ]);
    for (const item of artifacts) {
      expect(evidence.getArtifact(item.artifactId)).toMatchObject({
        vehicleId,
        source: {
          sourceSystem: "onboard_recorder",
          schemaVersion: "mock-recorder-v1",
        },
      });
    }

    const roc = new RocOperationsController(
      new RocOperationsService(
        new SafetyOperatorService(audit),
        undefined,
        evidence,
        tesla,
      ),
    );
    const vehicles = roc.listVehicles().data;
    const provider = roc.getProviderHealth().data;
    expect(vehicles.items).toContainEqual(
      expect.objectContaining({ vehicleId, location }),
    );
    expect(provider.item.items).toContainEqual(
      expect.objectContaining({
        providerCode: "onboard_recorder",
        status: "healthy",
      }),
    );
    for (const payload of [
      vehicles,
      provider,
      roc.getOverview().data,
      roc.listAlerts().data,
      roc.listTakeovers().data,
      roc.listTrips().data,
    ]) {
      const readback = { refresh: payload.refresh, usingFallback: false };
      expect(supportsRocEvidenceClaim(readback, "simulation")).toBe(true);
      expect(supportsRocEvidenceClaim(readback, "real_vehicle")).toBe(false);
    }

    evidence.updateRecorderHealth(recorder.recorderId, {
      overall: "unhealthy",
      cameraState: "error",
    });
    expect(evidence.getNoNewDispatchSignal(vehicleId)).toMatchObject({
      active: true,
      reasonCode: "RECORDER_UNHEALTHY",
    });
    expect(roc.getProviderHealth().data.item.items).toContainEqual(
      expect.objectContaining({
        providerCode: "onboard_recorder",
        status: "down",
        affectedVehicleIds: [vehicleId],
      }),
    );
  },
);

it("requires a concrete adapter before a non-mock recorder can register", () => {
  const evidence = new VehicleEvidenceService();
  expect(() =>
    evidence.registerRecorder({ ...recorder, vendorCode: "hardware" }),
  ).toThrow(
    expect.objectContaining({
      response: expect.objectContaining({
        error: expect.objectContaining({ code: "RECORDER_ADAPTER_REQUIRED" }),
      }),
    }),
  );
  expect(evidence.listRecorders()).toEqual([]);
});
