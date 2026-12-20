import {
  createEnterpriseFareRepositoryStub,
  createEnterpriseGeoServiceStub,
} from "../../../../tests/unit/enterprise-booking-quote-from-pricing-20261209/fare-geo-fixture";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpsDispatchEventsService } from "../../src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverSettingsController } from "../../src/modules/driver-settings/driver-settings.controller";
import { DriverSettingsRepository } from "../../src/modules/driver-settings/driver-settings.repository";
import type { DatabaseService } from "../../src/common/db";
import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { ForwarderRepository } from "../../src/modules/forwarder/forwarder.repository";
import { ForwarderService } from "../../src/modules/forwarder/forwarder.service";
import { SandboxAdapter } from "../../src/modules/forwarder/sandbox.adapter";
import { PlatformPresenceService } from "../../src/modules/platform-presence/platform-presence.service";
import { ShiftAttendanceRepository } from "../../src/modules/shift-attendance/shift-attendance.repository";
import { ShiftAttendanceService } from "../../src/modules/shift-attendance/shift-attendance.service";
import { CallcenterService } from "../../src/modules/callcenter/callcenter.service";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import { DriverSettingsService } from "../../src/modules/driver-settings/driver-settings.service";
import { OwnedAutonomousDispatchExecutorService } from "../../src/modules/owned-mobility/owned-autonomous-dispatch-executor.service";
import { OwnedMobilityController } from "../../src/modules/owned-mobility/owned-mobility.controller";
import { OwnedMobilityTaskEventsService } from "../../src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";

const driverId = "drv-demo-001";
const pickup = { address: "Test pickup", lat: 24.25, lng: 120.52 };
const now = "2026-12-12T07:30:00.000Z";

async function fixture(distanceKm: number | null = 0.1) {
  const events = new EventEmitter2();
  const audit = new AuditNotificationService();
  const dispatchEvents = new OpsDispatchEventsService(events);
  const profiles = new DriverProfileService(audit);
  const registry = new RegulatoryRegistryService(
    dispatchEvents,
    audit,
    profiles,
  );
  const settings = new DriverSettingsService(audit);
  const args: ConstructorParameters<typeof OwnedMobilityService> = [
    registry,
    audit,
    new CallcenterService(audit),
    new OwnedMobilityTaskEventsService(events),
    dispatchEvents,
  ];
  const presence = new PlatformPresenceService();
  const shifts = new ShiftAttendanceService(audit);
  const adapter = new SandboxAdapter();
  const forwarder = new ForwarderService(registry, audit, [adapter]);
  args[18] = presence;
  args[24] = createEnterpriseGeoServiceStub();
  args[25] = createEnterpriseFareRepositoryStub();
  args[28] = settings;
  args[29] = shifts;
  args[30] = forwarder;
  const mobility = new OwnedMobilityService(...args);
  if (distanceKm !== null)
    await registry.recordDriverLocation({
      driverId,
      lat: pickup.lat + (distanceKm / 6371) * (180 / Math.PI),
      lng: pickup.lng,
      accuracyM: 10,
    });
  const { orderId } = await mobility.createPassengerOrder({
    pickup,
    dropoff: { address: "Test destination", lat: 24.27, lng: 120.55 },
    passenger: { name: "Probe rider", phone: "0900000000" },
  });
  const candidates = async () =>
    (await mobility.listEligibleDispatchCandidatesForOrder(orderId)).map(
      (c) => c.driverId,
    );
  return {
    registry,
    mobility,
    settings,
    orderId,
    candidates,
    audit,
    presence,
    shifts,
    profiles,
    adapter,
    forwarder,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(now));
  vi.stubEnv("DRTS_OWNED_AUTO_ACCEPT_ALLOWED", "true");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("owned dispatch preferences", () => {
  it("applies a saved kilometre limit even though ETA rounds to the same minute", async () => {
    const { settings, candidates } = await fixture(1.001);
    expect(await candidates()).toContain(driverId);
    await settings.updateSettings(driverId, { maxAcceptRadius: 1 });
    expect(await candidates()).not.toContain(driverId);
  });

  it("rejects opt-in when the platform has not allowed it", async () => {
    vi.stubEnv("DRTS_OWNED_AUTO_ACCEPT_ALLOWED", undefined);
    const { settings } = await fixture();
    await expect(
      settings.updateSettings(driverId, {
        autoAcceptByPlatform: { owned: true },
      }),
    ).rejects.toMatchObject({ code: "AUTO_ACCEPT_NOT_ALLOWED" });
  });

  it("preserves explicit consent independently of legacy global preferences", async () => {
    const { settings } = await fixture();
    const old = await settings.updateSettings(driverId, {
      autoAcceptEnabled: true,
    });
    expect(old.autoAcceptByPlatform?.owned).not.toBe(true);
    await settings.updateSettings(driverId, {
      autoAcceptByPlatform: { owned: true },
    });
    const saved = await settings.updateSettings(driverId, { language: "en" });
    expect(saved.autoAcceptByPlatform?.owned).toBe(true);
    expect(saved.autoAcceptEnabled).toBe(true);
  });
});

describe("automatic matching and manual assignment", () => {
  it.each([5, 5.001])(
    "checks the inclusive default of 5 km at %s km",
    async (distance) => {
      const { candidates, settings } = await fixture(distance);
      expect((await candidates()).includes(driverId)).toBe(distance === 5);
      await settings.updateSettings(driverId, { maxAcceptRadius: 6 });
      expect(await candidates()).toContain(driverId);
      await settings.updateSettings(driverId, { maxAcceptRadius: null });
      expect((await candidates()).includes(driverId)).toBe(distance === 5);
    },
  );

  it("excludes stale positions at matching time, including offline reuploads", async () => {
    const { registry, candidates, mobility, orderId } = await fixture();
    vi.setSystemTime(Date.parse(now) + 90000);
    expect(await candidates()).toContain(driverId);
    vi.setSystemTime(Date.parse(now) + 90002);
    await registry.recordDriverLocation({
      driverId,
      lat: pickup.lat,
      lng: pickup.lng,
      recordedAt: new Date(Date.parse(now) + 1).toISOString(),
    });
    expect(await candidates()).not.toContain(driverId);
    expect(await mobility.executeAutoDispatch(orderId)).toMatchObject({
      status: "no_supply",
    });
    expect(mobility.getDriverTasksForOrder(orderId)).toHaveLength(0);
  });

  it("requires a driver position with adequate accuracy", async () => {
    const { registry, candidates } = await fixture(null);
    expect(await candidates()).not.toContain(driverId);
    await registry.recordDriverLocation({
      driverId,
      lat: pickup.lat,
      lng: pickup.lng,
      accuracyM: 101,
    });
    expect(await candidates()).not.toContain(driverId);
  });

  it("does not turn a fallback ETA for a text pickup into a valid distance", async () => {
    const { mobility } = await fixture();
    const { orderId } = await mobility.createPassengerOrder({
      pickup: { address: "No pin" },
      dropoff: { address: "Destination" },
      passenger: { name: "Probe rider", phone: "0900000000" },
    });
    expect(
      await mobility.listEligibleDispatchCandidatesForOrder(orderId),
    ).toEqual([]);
  });

  it("applies a driver's radius when business reservations enter matching", async () => {
    const { mobility, settings } = await fixture(2);
    const { orderId } = await mobility.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: new Date(Date.now() + 3600000).toISOString(),
        reservationWindowEnd: new Date(Date.now() + 7200000).toISOString(),
        pickup,
        dropoff: { address: "Destination", lat: 24.27, lng: 120.55 },
        passenger: { name: "Probe rider", phone: "0900000000" },
      },
      "tenant-demo-001",
    );
    expect(
      await mobility.listEligibleDispatchCandidatesForOrder(orderId),
    ).toEqual([expect.objectContaining({ driverId })]);
    await settings.updateSettings(driverId, { maxAcceptRadius: 1 });
    expect(
      await mobility.listEligibleDispatchCandidatesForOrder(orderId),
    ).toEqual([]);
  });

  async function airportReservation(direction: "pickup" | "dropoff") {
    vi.stubEnv("SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES", "1");
    const { mobility, registry } = await fixture(null);
    const ops = new OwnedMobilityController(
      mobility,
      mobility.getIdempotencyService(),
    );
    await registry.recordDriverLocation({
      driverId,
      lat: 25.0142,
      lng: 121.4636,
      accuracyM: 5,
    });
    const terminal = { address: "Terminal 1", lat: 25.0797, lng: 121.2342 };
    const city = { address: "City Hall", lat: 25.0375, lng: 121.5637 };
    const { orderId } = await mobility.createTenantBooking(
      {
        businessDispatchSubtype: "credit_card_airport_transfer",
        direction,
        flightNo: "SIM-101",
        reservationWindowStart: new Date(Date.now() + 120_000).toISOString(),
        reservationWindowEnd: new Date(Date.now() + 1_920_000).toISOString(),
        pickup: direction === "pickup" ? terminal : city,
        dropoff: direction === "pickup" ? city : terminal,
        passenger: { name: "Probe rider", phone: "0900000000" },
      },
      "tenant-demo-001",
    );
    return { mobility, ops, registry, orderId };
  }

  it.each(["pickup", "dropoff"] as const)(
    "keeps Ops manual assignment available for airport %s outside the radius inside the confirmation window",
    async (direction) => {
      const { mobility, ops, orderId } = await airportReservation(direction);
      expect(
        await mobility.listEligibleDispatchCandidatesForOrder(orderId),
      ).toEqual([]);
      const { data: job } = await ops.dispatchOrder(
        orderId,
        { mode: "auto" },
        undefined,
        "open-job",
      );
      const { data } = await ops.listDispatchCandidates(job.dispatchJobId);
      const pair = data.items.find(
        (candidate) => candidate.driverId === driverId,
      );
      expect(pair).toBeDefined();
      expect(mobility.getOrder(orderId).exceptionHold).toBeNull();
      expect(mobility.getDriverTasksForOrder(orderId)).toHaveLength(0);
      const { data: task } = await ops.assignDispatch(
        {
          dispatchJobId: job.dispatchJobId,
          driverId,
          vehicleId: pair!.vehicleId,
        },
        undefined,
        "assign",
      );
      expect(mobility.getDriverTask(task.taskId).status).toBe(
        "pending_acceptance",
      );
    },
  );

  it("keeps a reservation on hold if Ops has no qualified driver", async () => {
    const { mobility, ops, orderId, registry } =
      await airportReservation("pickup");
    registry.updateDriverWorkState(driverId, { workState: "offline" });
    const { data: job } = await ops.dispatchOrder(
      orderId,
      { mode: "auto" },
      undefined,
      "open-empty-job",
    );
    expect(
      (await ops.listDispatchCandidates(job.dispatchJobId)).data.items,
    ).toEqual([]);
    expect(mobility.getOrder(orderId).exceptionHold?.reasonCode).toBe(
      "no_eligible_supply",
    );
    expect(mobility.getDriverTasksForOrder(orderId)).toHaveLength(0);
  });

  it.each([false, true])(
    "excludes a distant driver from an autonomous reservation round (Ops job already open: %s)",
    async (alreadyOpen) => {
      const { mobility, ops, orderId } = await airportReservation("dropoff");
      if (alreadyOpen) {
        const { data: job } = await ops.dispatchOrder(
          orderId,
          { mode: "auto" },
          undefined,
          "open-before-offer",
        );
        expect(job.status).toBe("reserved");
      }
      const result = await mobility.executeAutoDispatch(orderId);
      expect(result.status).toBe("no_supply");
      expect(mobility.getOrder(orderId).exceptionHold?.reasonCode).toBe(
        "no_eligible_supply",
      );
      expect(mobility.getDriverTasksForOrder(orderId)).toHaveLength(0);
      // Booking itself also creates a hold. Only a job opened for the
      // operator should have recorded supply for this reservation.
      const jobHold = mobility
        .listDispatchTrace(orderId)
        .find(
          (trace) =>
            trace.eventType === "reservation.hold.created" &&
            trace.details?.dispatchJobId === result.dispatchJobId,
        );
      if (alreadyOpen)
        expect(jobHold?.details?.candidateCount).toBeGreaterThan(0);
      else expect(jobHold).toBeUndefined();
    },
  );

  it("can issue a pending offer with a fresh position but no online heartbeat", async () => {
    const { settings, mobility, orderId } = await fixture();
    await settings.updateSettings(driverId, {
      autoAcceptByPlatform: { owned: true },
    });
    const offer = await mobility.executeAutoDispatch(orderId);
    expect(offer.status).toBe("offered");
    expect(mobility.getDriverTask(offer.taskId!).status).toBe(
      "pending_acceptance",
    );
  });

  it.each(["radius", "movement", "expiry"])(
    "does not issue an automatic offer after a change in %s since selection",
    async (change) => {
      const { mobility, settings, registry, orderId } = await fixture(2);
      const { dispatchJobId } = await mobility.dispatchOrder(orderId, {
        mode: "auto",
      });
      const [pair] =
        await mobility.listEligibleDispatchCandidatesForOrder(orderId);
      expect(pair?.driverId).toBe(driverId);
      vi.setSystemTime(Date.parse(now) + (change === "expiry" ? 90_001 : 1));
      if (change === "radius")
        await settings.updateSettings(driverId, { maxAcceptRadius: 1 });
      if (change === "movement")
        await registry.recordDriverLocation({
          driverId,
          lat: pickup.lat + 0.1,
          lng: pickup.lng,
        });
      await expect(
        mobility.createDispatchAssignment(
          mobility.requireDispatchJob(dispatchJobId),
          mobility.requireOrder(orderId),
          pair!.vehicleId,
          driverId,
          null,
          undefined,
          { dispatchAttemptSequence: 1 },
        ),
      ).rejects.toMatchObject({
        code: "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
      });
      expect(mobility.getDriverTasksForOrder(orderId)).toHaveLength(0);
    },
  );

  it("keeps a qualified manual assignment outside the radius pending until manually accepted", async () => {
    const { mobility, settings, orderId } = await fixture(2);
    const { dispatchJobId } = await mobility.dispatchOrder(orderId, {
      mode: "auto",
    });
    await settings.updateSettings(driverId, {
      maxAcceptRadius: 1,
      autoAcceptByPlatform: { owned: true },
    });
    expect(
      await mobility.listEligibleDispatchCandidatesForOrder(orderId),
    ).toEqual([]);
    const [pair] = await mobility.listDispatchCandidates(dispatchJobId);
    expect(pair?.driverId).toBe(driverId);
    const { taskId } = await mobility.assignDispatch({
      dispatchJobId,
      driverId,
      vehicleId: pair!.vehicleId,
    });
    expect(mobility.getDriverTask(taskId).status).toBe("pending_acceptance");
    await mobility.acceptDriverTask(taskId, { acceptedAt: now });
    expect(mobility.getOrder(orderId).status).toBe("driver_accepted");
  });

  it("does not apply owned preferences to a forwarder mirror", async () => {
    const { mobility, settings, orderId, candidates } = await fixture(2);
    await settings.updateSettings(driverId, { maxAcceptRadius: 1 });
    expect(await candidates()).toEqual([]);
    mobility.registerForwarderSource(orderId, "forwarder_sandbox");
    expect(await candidates()).toContain(driverId);
  });
});

async function readyDriver(
  options: {
    bound?: boolean;
    working?: boolean;
    online?: boolean;
    optIn?: boolean;
  } = {},
) {
  const f = await fixture(null);
  const deviceId = "driver-phone";
  const vehicleId = "veh-demo-001";
  if (options.bound !== false)
    f.profiles.recordDeviceBinding(driverId, {
      bindingId: "binding-1",
      deviceId,
      deviceLabel: null,
      status: "active",
      issuedAt: now,
      refreshedAt: now,
      revokedAt: null,
    });
  if (options.working !== false)
    await f.shifts.clockIn({ driverId, vehicleId });
  const { items } = await f.registry.recordDriverLocationBatch({
    items: [
      {
        eventId: "6c21077f-b086-473d-8bce-a4fd85c18412",
        driverId,
        deviceId,
        vehicleId,
        taskId: null,
        sequenceNo: 1,
        recordedAt: now,
        lat: pickup.lat,
        lng: pickup.lng,
        accuracyM: 10,
        workState: options.online === false ? "offline" : "available",
        appState: "foreground",
        transportMode: "foreground",
        networkType: "unknown",
      },
    ],
  });
  expect(items[0]?.currentLocationUpdated).toBe(true);
  const prefs = await f.settings.updateSettings(
    driverId,
    options.optIn === false
      ? { autoAcceptEnabled: true }
      : { autoAcceptByPlatform: { owned: true } },
  );
  if (options.optIn !== false)
    expect(prefs.autoAcceptByPlatform?.owned).toBe(true);
  return f;
}

describe("automatic acceptance of a new owned offer", () => {
  it("occupies the original reservation and audits the accepted task once across redelivery", async () => {
    const { mobility, orderId, audit } = await readyDriver();
    const offer = await mobility.executeAutoDispatch(orderId);
    expect(offer.driverId).toBe(driverId);
    expect(offer.status).toBe("already_assigned");
    expect(mobility.getDriverTask(offer.taskId!).status).toBe("accepted");
    expect(mobility.getOrder(orderId).status).toBe("driver_accepted");
    await mobility.executeAutoDispatch(orderId);
    const executor = mobility.getAutonomousDispatchExecutor();
    expect(
      executor.getReceipt(`assignment:${offer.assignmentId}:accept`)?.status,
    ).toBe("succeeded");
    expect(executor.getInMemReservations().map((row) => row.status)).toEqual([
      "occupied",
      "occupied",
    ]);
    expect(
      audit
        .listAuditLogs()
        .filter((log) => log.actionName === "auto_accept_task"),
    ).toHaveLength(1);
  });

  it.each([
    { bound: false },
    { working: false },
    { online: false },
    { optIn: false },
  ])("leaves an offer pending with %j", async (options) => {
    const { mobility, orderId } = await readyDriver(options);
    const result = await mobility.executeAutoDispatch(orderId);
    expect(mobility.getDriverTask(result.taskId!).status).toBe(
      "pending_acceptance",
    );
  });
});

const firstDriver = "drv-demo-002";

async function pairedDrivers() {
  const f = await readyDriver();
  // Two eligible drivers share the taxi. The second can only receive an
  // offer once both the original driver and the vehicle have been released.
  f.registry.updateDriverWorkState(firstDriver, { workState: "available" });
  f.registry.publishCommittedSupplyPair({
    vehicleId: "veh-demo-001",
    driverId: firstDriver,
    etaMinutes: 1,
  });
  await f.registry.recordDriverLocation({
    driverId: firstDriver,
    lat: pickup.lat + 0.02,
    lng: pickup.lng,
    accuracyM: 10,
  });
  expect(await f.candidates()).toEqual([firstDriver, driverId]);
  return { ...f, executor: f.mobility.getAutonomousDispatchExecutor() };
}

describe("autonomous offer rounds", () => {
  it("returns the committed acceptance from direct dispatch and both receipt replays", async () => {
    const { mobility, orderId, audit } = await readyDriver();
    const executor = new OwnedAutonomousDispatchExecutorService(mobility);
    const first = await executor.requestDispatch(orderId);
    expect(mobility.getDriverTask(first.taskId!).status).toBe("accepted");
    expect(first.status).toBe("already_assigned");
    expect(await executor.requestDispatch(orderId)).toEqual(first);
    expect(await executor.executeOfferRound(orderId)).toEqual(first);
    for (const key of [
      first.operationKey!,
      `order:${orderId}:request_dispatch`,
    ])
      expect(executor.getReceipt(key)?.result).toEqual(first);
    expect(
      executor.getReceipt(`assignment:${first.assignmentId}:accept`)?.status,
    ).toBe("succeeded");
    expect(executor.getOutboxRecords()).toMatchObject([
      { outboxId: first.outboxId },
    ]);
    expect(executor.getInMemReservations().map((r) => r.status)).toEqual([
      "occupied",
      "occupied",
    ]);
    expect(
      audit
        .listAuditLogs()
        .filter((log) => log.actionName === "auto_accept_task"),
    ).toHaveLength(1);
  });

  it("keeps an unapproved offer pending even when the platform allows it on replay", async () => {
    const { mobility, orderId, audit } = await readyDriver();
    vi.stubEnv("DRTS_OWNED_AUTO_ACCEPT_ALLOWED", "false");
    const executor = mobility.getAutonomousDispatchExecutor();
    const offer = await executor.requestDispatch(orderId);
    expect(offer.status).toBe("offered");
    vi.stubEnv("DRTS_OWNED_AUTO_ACCEPT_ALLOWED", "true");
    expect(await mobility.executeAutoDispatch(orderId)).toEqual(offer);
    expect(await executor.executeOfferRound(orderId)).toEqual(offer);
    expect(mobility.getDriverTask(offer.taskId!).status).toBe(
      "pending_acceptance",
    );
    expect(executor.getOutboxRecords()).toHaveLength(1);
    expect(
      audit
        .listAuditLogs()
        .some((log) => log.actionName === "auto_accept_task"),
    ).toBe(false);
  });

  it.each(["reject", "timeout"])(
    "accepts and replays the next offer after %s",
    async (action) => {
      vi.stubEnv("DISPATCH_ACCEPTANCE_TIMEOUT_MS", "60000");
      const { executor, mobility, orderId, audit } = await pairedDrivers();
      const offer = await executor.requestDispatch(orderId);
      expect(offer).toMatchObject({ driverId: firstDriver, status: "offered" });
      if (action === "timeout")
        vi.setSystemTime(new Date(offer.acceptanceDeadline!));
      const retry = () =>
        action === "reject"
          ? executor.handleDriverReject(offer.taskId!, {
              reasonCode: "declined",
            })
          : executor.handleOfferTimeout({
              orderId,
              round: offer.round,
              targetJobId: offer.dispatchJobId,
              targetAssignmentId: offer.assignmentId!,
              assignmentVersion: offer.round,
              acceptanceDeadline: offer.acceptanceDeadline!,
            });
      const [result, concurrent] = await Promise.all([retry(), retry()]);
      expect(concurrent).toEqual(result);
      const next = result.nextOffer!;
      expect(next).toMatchObject({
        driverId,
        round: 2,
        status: "already_assigned",
      });
      expect(mobility.getDriverTask(next.taskId!).status).toBe("accepted");
      expect(await retry()).toEqual(result);
      if (action === "reject") {
        expect(
          audit
            .listAuditLogs()
            .filter((log) => log.actionName === "reject_task"),
        ).toHaveLength(1);
      }
      expect(await executor.executeOfferRound(orderId, { round: 2 })).toEqual(
        next,
      );
      expect(executor.getReceipt(next.operationKey!)?.result).toEqual(next);
      expect(executor.getOutboxRecords().map((r) => r.outboxId)).toEqual([
        offer.outboxId,
        next.outboxId,
      ]);
      expect(executor.getInMemReservations().map((r) => r.status)).toEqual([
        "released",
        "released",
        "occupied",
        "occupied",
      ]);
      expect(
        audit
          .listAuditLogs()
          .filter((log) => log.actionName === "auto_accept_task"),
      ).toHaveLength(1);
    },
  );

  it.each([true, false])(
    "releases provisional capacity on a radius change (alternate available: %s)",
    async (alternate) => {
      const { executor, mobility, settings, orderId, presence } =
        await pairedDrivers();
      const job = await mobility.dispatchOrder(orderId, { mode: "auto" });
      // Interleave a real preference save with the presence lookup on the
      // provisional hold. All eligibility and assignment checks run normally.
      const check = presence.findDispatchBlockingPresence.bind(presence);
      vi.spyOn(presence, "findDispatchBlockingPresence").mockImplementation(
        async (id) => {
          if (id === firstDriver && executor.getInMemReservations().length)
            await settings.updateSettings(id, { maxAcceptRadius: 1 });
          return check(id);
        },
      );
      const options = { excludedDriverIds: alternate ? [] : [driverId] };
      const result = await executor.executeOfferRound(orderId, options);
      expect(result.dispatchJobId).toBe(job.dispatchJobId);
      expect(settings.getSettings(firstDriver).maxAcceptRadius).toBe(1);
      expect(await executor.executeOfferRound(orderId, options)).toEqual(
        result,
      );
      expect(
        mobility.getDriverTasksForOrder(orderId).map((t) => t.driverId),
      ).toEqual(alternate ? [driverId] : []);
      expect(executor.getOutboxRecords()).toHaveLength(alternate ? 1 : 0);
      expect(executor.getInMemReservations().map((r) => r.status)).toEqual(
        alternate ? ["occupied", "occupied"] : [],
      );
      expect(result.status).toBe(alternate ? "already_assigned" : "no_supply");
      if (!alternate)
        expect(mobility.getOrder(orderId).status).toBe("delayed_queue");
    },
  );
});

// Hold the first post-outbox settings response, preserving the real read.
// The executor resumes with that snapshot and must revalidate under the
// normal acceptance path even if consent or the winning command changed.
async function pendingOffer() {
  const f = await readyDriver();
  const executor = f.mobility.getAutonomousDispatchExecutor();
  let signal!: () => void;
  let release!: () => void;
  const published = new Promise<void>((resolve) => {
    signal = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = f.settings.readForDispatch.bind(f.settings);
  const barrier = vi
    .spyOn(f.settings, "readForDispatch")
    .mockImplementation(async (...args) => {
      const records = await read(...args);
      if (executor.getOutboxRecords().length) {
        barrier.mockRestore();
        signal();
        await resume;
      }
      return records;
    });
  const dispatch = executor.requestDispatch(f.orderId);
  const early = await Promise.race([published, dispatch]);
  expect(early).toBeUndefined();
  const offer = f.mobility.getActiveDispatchAssignmentForOrder(f.orderId)!;
  expect(offer).toMatchObject({ status: "assigned", driverId });
  expect(executor.getInMemReservations().map((r) => r.assignmentId)).toEqual([
    offer.assignmentId,
    offer.assignmentId,
  ]);
  expect(
    executor.getReceipt(`job:${offer.dispatchJobId}:round:1:offer`),
  ).toBeNull();
  const finish = () => {
    release();
    return dispatch;
  };
  return { ...f, executor, offer, taskId: offer.taskId, finish };
}

describe("automatic acceptance revalidates the exact offer", () => {
  it.each(["reject", "cancel", "replace", "manual"] as const)(
    "does not undo a winning %s command",
    async (action) => {
      const { mobility, orderId, offer, taskId, audit, finish, executor } =
        await pendingOffer();
      if (action === "reject")
        await mobility.rejectDriverTask(taskId, { reasonCode: "unavailable" });
      if (action === "cancel")
        await mobility.cancelOwnedOrder(orderId, { reason: "changed plans" });
      if (action === "manual")
        await mobility.acceptDriverTask(taskId, { acceptedAt: now });
      if (action === "replace")
        await mobility.reassignDispatch({
          dispatchJobId: offer.dispatchJobId,
          driverId,
          vehicleId: offer.vehicleId!,
          reasonCode: "ops",
        });
      const before = mobility.getOrder(orderId);
      const tasks = mobility.getDriverTasksForOrder(orderId);
      const result = await finish();
      expect(mobility.getDriverTasksForOrder(orderId)).toEqual(tasks);
      expect(mobility.getOrder(orderId)).toEqual(before);
      expect(await executor.requestDispatch(orderId)).toEqual(result);
      if (action === "manual") expect(result.status).toBe("already_assigned");
      else {
        expect(result.taskId).not.toBe(taskId);
        if (action === "replace")
          expect(result).toMatchObject({
            status: "offered",
            taskId:
              mobility.getActiveDispatchAssignmentForOrder(orderId)!.taskId,
          });
        else
          expect(result.status).toBe(
            action === "cancel" ? "terminal" : "no_supply",
          );
      }
      expect(
        executor.getReceipt(`job:${offer.dispatchJobId}:round:1:offer`)?.result,
      ).toEqual(result);
      const expected = action === "manual" ? "occupied" : "released";
      expect(executor.getInMemReservations().map((r) => r.status)).toEqual([
        expected,
        expected,
      ]);
      expect(executor.getOutboxRecords()).toHaveLength(1);
      expect(
        audit
          .listAuditLogs()
          .some((log) => log.actionName === "auto_accept_task"),
      ).toBe(false);
    },
  );

  it.each([
    "deadline",
    "round",
    "offline",
    "busy",
    "forwarded",
    "consent",
    "config",
    "clock-out",
  ] as const)(
    "blocks a late auto-accept after a change to %s",
    async (change) => {
      const {
        mobility,
        offer,
        settings,
        shifts,
        registry,
        presence,
        orderId,
        taskId,
        finish,
      } = await pendingOffer();
      if (change === "deadline")
        vi.setSystemTime(new Date(offer.acceptanceDeadline!));
      if (change === "offline")
        registry.updateDriverWorkState(driverId, { workState: "offline" });
      if (change === "busy") {
        // Sandbox presence is excluded from production dispatch by design.
        await presence.setBusy(driverId, "grab");
        expect(
          await presence.findDispatchBlockingPresence(driverId),
        ).toMatchObject({
          reason: "busy",
          platformCode: "grab",
        });
      }
      if (change === "forwarded")
        mobility.registerForwarderSource(orderId, "forwarder_sandbox");
      if (change === "consent")
        await settings.updateSettings(driverId, {
          autoAcceptByPlatform: { owned: false },
        });
      if (change === "config")
        vi.stubEnv("DRTS_OWNED_AUTO_ACCEPT_ALLOWED", "false");
      if (change === "clock-out") await shifts.clockOut({ driverId });
      if (change === "round") offer.assignmentVersion = 2;
      await finish();
      expect(mobility.getDriverTask(taskId).status).toBe("pending_acceptance");
      expect(mobility.getOrder(orderId).status).toBe("assigned");
    },
  );

  it("keeps a published offer pending if the final authority read fails", async () => {
    const { executor, mobility, settings, orderId, taskId, finish } =
      await pendingOffer();
    const unavailable = vi
      .spyOn(settings, "readForDispatch")
      .mockRejectedValueOnce(new Error("settings store unavailable"));
    const result = await finish();
    expect(unavailable).toHaveBeenCalledOnce();
    unavailable.mockRestore();
    expect(result.status).toBe("offered");
    expect(await executor.requestDispatch(orderId)).toEqual(result);
    expect(mobility.getDriverTask(taskId).status).toBe("pending_acceptance");
    expect(executor.getOutboxRecords()).toHaveLength(1);
    expect(executor.getInMemReservations().map((r) => r.status)).toEqual([
      "held",
      "held",
    ]);
    expect(
      executor.getReceipt(`assignment:${result.assignmentId}:accept`),
    ).toBeNull();
  });

  it("keeps the first result during concurrent duplicate acceptance and a late rejection", async () => {
    const { mobility, taskId, audit, orderId, executor, finish } =
      await pendingOffer();
    const request = mobility.executeAutoDispatch(orderId);
    const round = executor.executeOfferRound(orderId);
    const first = await finish();
    expect(await request).toEqual(first);
    expect(await round).toEqual(first);
    expect(executor.getOutboxRecords()).toHaveLength(1);
    expect(mobility.getDriverTask(taskId).status).toBe("accepted");
    await expect(
      mobility.rejectDriverTask(taskId, { reasonCode: "late" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      audit
        .listAuditLogs()
        .filter((log) => log.actionName === "auto_accept_task"),
    ).toHaveLength(1);
  });

  it("ignores a redelivered offer when a driver opts in later", async () => {
    const { mobility, settings, orderId } = await readyDriver({ optIn: false });
    const first = await mobility.executeAutoDispatch(orderId);
    await settings.updateSettings(driverId, {
      autoAcceptByPlatform: { owned: true },
    });
    await mobility.executeAutoDispatch(orderId);
    expect(mobility.getDriverTask(first.taskId!).status).toBe(
      "pending_acceptance",
    );
  });

  it("keeps business reservations manual even for a live opted-in driver", async () => {
    const { mobility } = await readyDriver();
    const { orderId } = await mobility.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: new Date(Date.now() + 3600000).toISOString(),
        reservationWindowEnd: new Date(Date.now() + 7200000).toISOString(),
        pickup,
        dropoff: { address: "Destination", lat: 24.27, lng: 120.55 },
        passenger: { name: "Probe rider", phone: "0900000000" },
      },
      "tenant-demo-001",
    );
    const offer = await mobility.executeAutoDispatch(orderId);
    expect(mobility.getDriverTask(offer.taskId!).status).toBe(
      "pending_acceptance",
    );
  });
});

describe("driver consent and revocation", () => {
  it("limits opt-in to the authenticated owner and rejects unsupported platform keys", async () => {
    const { settings } = await fixture();
    const controller = new DriverSettingsController(settings);
    const me = {
      realm: "driver",
      actorId: driverId,
    } as BootstrapRequestIdentity;
    const patch = { autoAcceptByPlatform: { owned: true } };
    expect(() =>
      controller.updateSettings("drv-demo-002", patch, me),
    ).toThrow();
    expect(() =>
      controller.updateSettings(driverId, patch, { ...me, realm: "system" }),
    ).toThrow();
    await expect(
      controller.updateSettings(
        driverId,
        { autoAcceptByPlatform: { owned: true, ...{ uber: true } } },
        me,
      ),
    ).rejects.toMatchObject({ code: "INVALID_AUTO_ACCEPT_PLATFORM" });
    expect(settings.getSettings(driverId).autoAcceptByPlatform?.owned).not.toBe(
      true,
    );
    const saved = await controller.updateSettings(driverId, patch, me);
    expect(saved.data.autoAcceptByPlatform?.owned).toBe(true);
    await controller.updateSettings(
      driverId,
      { autoAcceptByPlatform: { owned: false } },
      me,
    );
    expect(settings.getSettings(driverId).autoAcceptByPlatform?.owned).toBe(
      false,
    );
  });

  it("rechecks the binding after an offer was created", async () => {
    const { profiles, mobility, finish, taskId } = await pendingOffer();
    profiles.recordDeviceBindingRevocation(driverId, "binding-1", now);
    await finish();
    expect(mobility.getDriverTask(taskId).status).toBe("pending_acceptance");
  });

  it("preserves a rejection that commits while acceptance reads are in flight", async () => {
    const { mobility, finish, taskId } = await pendingOffer();
    const attempt = finish();
    await mobility.rejectDriverTask(taskId, { reasonCode: "declined" });
    await attempt;
    expect(mobility.getDriverTask(taskId).status).toBe("rejected");
  });
});

describe("cancellation while matching", () => {
  it.each([1, 2, 3, 4, "no supply"] as const)(
    "keeps cancellation committed at settings read %s",
    async (stage) => {
      const { mobility, audit, orderId, settings } =
        stage === "no supply" ? await fixture(2) : await readyDriver();
      if (stage === "no supply")
        await settings.updateSettings(driverId, { maxAcceptRadius: 1 });
      const executor = mobility.getAutonomousDispatchExecutor();
      const read = settings.readForDispatch.bind(settings);
      let count = 0;
      vi.spyOn(settings, "readForDispatch").mockImplementation(
        async (...args) => {
          const records = await read(...args);
          if (++count === (stage === "no supply" ? 1 : stage)) {
            await mobility.cancelOwnedOrder(orderId, {
              reason: "changed plans",
            });
            expect(mobility.getOrder(orderId).status).toBe("cancelled");
          }
          return records;
        },
      );
      const dispatch = executor.requestDispatch(orderId);
      if (stage === 4) await dispatch;
      else
        await expect
          .soft(dispatch)
          .rejects.toMatchObject({ code: "DISPATCH_ROUND_SUPERSEDED" });
      expect(mobility.getOrder(orderId)).toMatchObject({
        status: "cancelled",
        cancelReason: "changed plans",
      });
      expect(
        mobility.getDriverTasksForOrder(orderId).map((t) => t.status),
      ).toEqual(stage === 4 ? ["cancelled"] : []);
      expect(executor.getOutboxRecords()).toHaveLength(stage === 4 ? 1 : 0);
      expect(
        executor.getInMemReservations().filter((r) => r.status !== "released"),
      ).toEqual([]);
      expect(
        audit
          .listAuditLogs()
          .filter((log) => log.actionName === "auto_accept_task"),
      ).toEqual([]);
    },
  );
});

describe("native forwarder lock order", () => {
  it.each(["sync", "reconciliation"] as const)(
    "restarts %s before writing for a driver revealed by the locked mirror",
    async (operation) => {
      const { forwarder, registry, audit, adapter } = await fixture();
      const { mirrorOrderId } = await forwarder.ingestExternalOrder({
        platformCode: adapter.platformCode,
        externalOrderId: "native-lock-order",
        payload: { serviceBucket: "standard_taxi" },
      });
      const order = await forwarder.engageManualFallback(mirrorOrderId, {
        reason: "awaiting platform confirmation",
      });
      const peer = "drv-demo-004";
      const stale = { ...order, acceptedDriverId: peer };
      const current = {
        ...order,
        acceptedDriverId: driverId,
        updatedAt: new Date(Date.parse(order.updatedAt) + 1).toISOString(),
      };

      // Only the DB boundary is simulated. A peer changes the driver between
      // readback and FOR UPDATE. Record actual transaction and query order.
      const events: string[] = [];
      let changed = false;
      const query = async (sql: string, args: unknown[] = []) => {
        if (sql.includes("FOR UPDATE")) {
          changed = true;
          events.push("mirror");
        } else if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
          events.push(`write:${JSON.parse(String(args[6])).acceptedDriverId}`);
        } else if (sql.includes("pg_advisory_xact_lock")) {
          events.push(String(args[0]));
        } else if (["BEGIN", "ROLLBACK", "COMMIT"].includes(sql)) {
          events.push(sql);
        }
        return { rows: [{ record: changed ? current : stale }], rowCount: 1 };
      };
      const repository = new ForwarderRepository({
        isEnabled: () => true,
        query,
        connect: async () => ({ query, release: () => undefined }),
      } as unknown as DatabaseService);
      const service = new ForwarderService(
        registry,
        audit,
        [adapter],
        repository,
      );
      const result =
        operation === "sync"
          ? await service.syncNativeStatus(mirrorOrderId, {
              nativeStatus: "lost_race",
            })
          : await service.completeReconciliation(mirrorOrderId, {
              nativeStatus: "completed",
              mismatchCount: 0,
            });
      expect(result.status).toBe(
        operation === "sync" ? "lost_race" : "completed_synced",
      );
      expect(events).toEqual([
        "BEGIN",
        `dispatch-driver-acceptance:${peer}`,
        "mirror",
        "ROLLBACK",
        "BEGIN",
        `dispatch-driver-acceptance:${driverId}`,
        "mirror",
        `write:${driverId}`,
        "COMMIT",
      ]);
    },
  );
});

async function competingRelay() {
  const f = await pendingOffer();
  const { forwarder, adapter } = f;
  const { mirrorOrderId } = await forwarder.ingestExternalOrder({
    platformCode: adapter.platformCode,
    externalOrderId: "other-platform-trip",
    payload: { serviceBucket: "standard_taxi" },
  });
  await forwarder.broadcastOrder(mirrorOrderId, {
    candidateDriverIds: [driverId],
  });
  const accept = () => forwarder.acceptForwardedOrder(mirrorOrderId, driverId);
  const confirm = async () => {
    await forwarder.syncNativeStatus(mirrorOrderId, {
      nativeStatus: "confirmed_by_platform",
    });
    expect(forwarder.listOrders()).toMatchObject([
      {
        acceptedDriverId: driverId,
        status: "confirmed_by_platform",
      },
    ]);
  };
  return { ...f, accept, confirm, mirrorOrderId };
}

function duringFinalPresence(
  presence: PlatformPresenceService,
  change: () => Promise<void>,
) {
  const read = presence.findDispatchBlockingPresence.bind(presence);
  let count = 0;
  vi.spyOn(presence, "findDispatchBlockingPresence").mockImplementation(
    async (...args) => {
      if (++count === 2) await change();
      return read(...args);
    },
  );
  return () => expect(count).toBeGreaterThanOrEqual(2);
}

describe("competing relay and owned acceptance", () => {
  it.each(["confirmed", "awaiting ACK", "final presence"] as const)(
    "keeps owned pending when a relay is %s",
    async (stage) => {
      const { adapter, mobility, presence, finish, taskId, accept, confirm } =
        await competingRelay();
      if (stage === "awaiting ACK") {
        let sent!: () => void;
        let release!: () => void;
        const started = new Promise<void>((resolve) => {
          sent = resolve;
        });
        const ack = new Promise<void>((resolve) => {
          release = resolve;
        });
        const original = adapter.accept.bind(adapter);
        vi.spyOn(adapter, "accept").mockImplementation(async (input) => {
          sent();
          await ack;
          return original(input);
        });
        const relay = accept();
        await Promise.race([started, relay]);
        await finish();
        release();
        await relay;
        await confirm();
      } else if (stage === "final presence") {
        const checked = duringFinalPresence(presence, async () => {
          await accept();
          await confirm();
        });
        await finish();
        checked();
      } else {
        await accept();
        await confirm();
        await finish();
      }
      expect(mobility.getDriverTask(taskId).status).toBe("pending_acceptance");
    },
  );

  it("blocks a manual accept during provider acceptance without issuing another offer", async () => {
    const f = await competingRelay();
    await f.accept();
    await expect(
      f.mobility.acceptDriverTask(f.taskId, { acceptedAt: now }),
    ).rejects.toMatchObject({ status: 409, code: "DRIVER_ALREADY_ACCEPTED" });
    await f.finish();
    expectUnacceptedOffer(f);
    expect(f.executor.getOutboxRecords()).toHaveLength(1);
    expect(
      f.audit
        .listAuditLogs()
        .filter((entry) => entry.actionName === "accept_task"),
    ).toHaveLength(0);
  });

  it("keeps the manual winner when relay and auto accept follow it", async () => {
    const f = await competingRelay();
    const send = vi.spyOn(f.adapter, "accept");
    await f.mobility.acceptDriverTask(f.taskId, { acceptedAt: now });
    await expect(f.accept()).rejects.toMatchObject({
      status: 409,
      code: "DRIVER_ALREADY_ACCEPTED",
    });
    await f.finish();
    expect(send).not.toHaveBeenCalled();
    expect(
      f.audit
        .listAuditLogs()
        .filter((entry) =>
          ["accept_task", "auto_accept_task"].includes(entry.actionName),
        ),
    ).toMatchObject([{ actionName: "accept_task" }]);
    expect(f.executor.getOutboxRecords()).toHaveLength(1);
  });

  it("releases the relay claim on native loss even before the late ACK", async () => {
    const f = await competingRelay();
    const original = f.adapter.accept.bind(f.adapter);
    vi.spyOn(f.adapter, "accept").mockImplementationOnce(async (input) => {
      await f.forwarder.syncNativeStatus(f.mirrorOrderId, {
        nativeStatus: "lost_race",
      });
      await f.finish();
      return original(input);
    });
    // A losing driver cannot obtain the winner's receipt or task view.
    await expect(f.accept()).rejects.toMatchObject({
      status: 404,
      code: "DRIVER_TASK_VIEW_NOT_FOUND",
    });
    expect(f.forwarder.listOrders()).toMatchObject([{ status: "lost_race" }]);
    expect(f.mobility.getDriverTask(f.taskId).status).toBe("accepted");
    expect(f.executor.getOutboxRecords()).toHaveLength(1);
  });

  it("stops relay before contacting the provider after owned acceptance wins", async () => {
    const { adapter, mobility, finish, taskId, accept } =
      await competingRelay();
    const send = vi.spyOn(adapter, "accept");
    await finish();
    expect(mobility.getDriverTask(taskId).status).toBe("accepted");
    await expect(accept()).rejects.toMatchObject({ status: 409 });
    expect(send).not.toHaveBeenCalled();
  });
});

function expectUnacceptedOffer(f: Awaited<ReturnType<typeof pendingOffer>>) {
  expect(f.mobility.getDriverTask(f.taskId).status).toBe("pending_acceptance");
  expect(f.executor.getInMemReservations().map((row) => row.status)).toEqual([
    "held",
    "held",
  ]);
  expect(
    f.audit
      .listAuditLogs()
      .filter((log) => log.actionName === "auto_accept_task"),
  ).toEqual([]);
}

describe("final suppression check before accepting", () => {
  it.each(["busy", "clock out", "cancel", "deadline", "manual"] as const)(
    "respects %s while matching suppression is resolving",
    async (change) => {
      const f = await pendingOffer();
      const check = f.registry.assertCurrentMatchingSuppressionClear.bind(
        f.registry,
      );
      const barrier = vi
        .spyOn(f.registry, "assertCurrentMatchingSuppressionClear")
        .mockImplementationOnce(async (...args) => {
          await check(...args);
          if (change === "busy") await f.presence.setBusy(driverId, "grab");
          if (change === "clock out") await f.shifts.clockOut({ driverId });
          if (change === "cancel")
            await f.mobility.cancelOwnedOrder(f.orderId, {
              reason: "changed plans",
            });
          if (change === "deadline")
            vi.setSystemTime(Date.parse(f.offer.acceptanceDeadline!));
          if (change === "manual")
            await f.mobility.acceptDriverTask(f.taskId, { acceptedAt: now });
        });
      const result = await f.finish();
      expect(barrier).toHaveBeenCalled();
      expect(await f.executor.requestDispatch(f.orderId)).toEqual(result);
      expect(f.executor.getOutboxRecords()).toHaveLength(1);
      const audits = f.audit
        .listAuditLogs()
        .filter((entry) =>
          ["accept_task", "auto_accept_task"].includes(entry.actionName),
        );
      if (change === "manual") {
        expect(audits).toMatchObject([{ actionName: "accept_task" }]);
        expect(f.mobility.getDriverTask(f.taskId).status).toBe("accepted");
      } else {
        expect(audits).toHaveLength(0);
        if (change === "cancel")
          expect(f.mobility.getOrder(f.orderId).status).toBe("cancelled");
        else expectUnacceptedOffer(f);
      }
    },
  );
});

describe("qualification during last shift read", () => {
  it("reads only the current driver's active shift synchronously without a database", async () => {
    const shifts = new ShiftAttendanceService(new AuditNotificationService());
    const active = await shifts.clockIn({ driverId, vehicleId: "vehicle-a" });
    const snapshot = shifts.getActiveShiftInMemory(driverId);
    expect(snapshot).toEqual(active);
    expect(shifts.getActiveShiftInMemory(firstDriver)).toBeNull();
    snapshot!.vehicleId = "other";
    expect(shifts.getActiveShiftInMemory(driverId)).toEqual(active);
    await shifts.clockOut({ driverId });
    expect(shifts.getActiveShiftInMemory(driverId)).toBeNull();
  });

  it("never authorizes from a cached shift when the database is enabled", async () => {
    const audit = new AuditNotificationService();
    const active = await new ShiftAttendanceService(audit).clockIn({
      driverId,
    });
    const db = {
      isEnabled: () => true,
      query: async (sql: string) => ({
        rows: sql.includes("phase1_driver_shifts") ? [{ record: active }] : [],
      }),
    } as unknown as DatabaseService;
    const shifts = new ShiftAttendanceService(
      audit,
      new ShiftAttendanceRepository(db),
    );
    await shifts.onModuleInit();
    expect(await shifts.listShifts(driverId)).toEqual([active]);
    expect(shifts.getActiveShiftInMemory(driverId)).toBeNull();
  });

  it.each(["clockOut", "setBusy"] as const)(
    "keeps the offer pending if %s completes after reading the active shift",
    async (action) => {
      const f = await pendingOffer();
      const list = f.shifts.listShifts.bind(f.shifts);
      vi.spyOn(f.shifts, "listShifts").mockImplementationOnce(async (id) => {
        const snapshot = await list(id);
        expect(snapshot).toMatchObject([{ driverId, status: "active" }]);
        if (action === "clockOut") await f.shifts.clockOut({ driverId });
        else await f.presence.setBusy(driverId, "grab");
        return snapshot;
      });
      await f.finish();
      if (action === "clockOut") {
        expect(await list(driverId)).toMatchObject([
          { driverId, status: "completed" },
        ]);
      } else {
        expect(
          await f.presence.findDispatchBlockingPresence(driverId),
        ).toMatchObject({ reason: "busy" });
      }
      expectUnacceptedOffer(f);
    },
  );
});

describe("qualification during final presence read", () => {
  it.each([
    "offline",
    "clock out",
    "binding revoked",
    "moved",
    "opt out",
  ] as const)(
    "does not occupy after the driver has changed to %s",
    async (change) => {
      const f = await pendingOffer();
      const checked = duringFinalPresence(f.presence, async () => {
        if (change === "offline")
          f.registry.updateDriverWorkState(driverId, { workState: "offline" });
        if (change === "clock out") await f.shifts.clockOut({ driverId });
        if (change === "binding revoked")
          f.profiles.recordDeviceBindingRevocation(driverId, "binding-1", now);
        if (change === "moved") {
          vi.setSystemTime(Date.now() + 1000);
          await f.registry.recordDriverLocation({
            driverId,
            lat: pickup.lat + 0.2,
            lng: pickup.lng,
            accuracyM: 10,
          });
        }
        if (change === "opt out")
          await f.settings.updateSettings(driverId, {
            autoAcceptByPlatform: { owned: false },
          });
      });
      await f.finish();
      checked();
      expectUnacceptedOffer(f);
    },
  );
});

describe("driver API and scheduler retries", () => {
  it.each(["reject", "timeout"] as const)(
    "after %s releases the exact offer and auto-accepts the alternate once",
    async (action) => {
      vi.stubEnv("DISPATCH_ACCEPTANCE_TIMEOUT_MS", "60000");
      const { mobility, orderId, executor, audit } = await pairedDrivers();
      const offer = await executor.requestDispatch(orderId);
      expect(offer).toMatchObject({ driverId: firstDriver, status: "offered" });
      if (action === "reject") {
        const controller = new OwnedMobilityController(
          mobility,
          mobility.getIdempotencyService(),
        );
        const reject = () =>
          controller.rejectDriverTask(
            offer.taskId!,
            { reasonCode: "declined" },
            {
              realm: "driver",
              actorId: firstDriver,
            } as BootstrapRequestIdentity,
          );
        expect((await reject()).data.status).toBe("rejected");
        expect((await reject()).data.status).toBe("rejected");
        expect(
          audit
            .listAuditLogs()
            .filter((row) => row.actionName === "reject_task"),
        ).toHaveLength(1);
      } else {
        vi.setSystemTime(Date.parse(offer.acceptanceDeadline!) + 1);
        expect(await mobility.runDispatchSchedulerSweep()).toMatchObject({
          acceptanceTimeouts: 1,
          failures: 0,
        });
        expect(await mobility.runDispatchSchedulerSweep()).toMatchObject({
          acceptanceTimeouts: 0,
          failures: 0,
        });
      }
      expect(mobility.getDriverTasksForOrder(orderId)).toMatchObject([
        { driverId, status: "accepted" },
        {
          driverId: firstDriver,
          status: action === "reject" ? "rejected" : "cancelled",
        },
      ]);
      expect(executor.getInMemReservations().map((row) => row.status)).toEqual([
        "released",
        "released",
        "occupied",
        "occupied",
      ]);
      expect(executor.getOutboxRecords()).toHaveLength(2);
      expect(
        audit
          .listAuditLogs()
          .filter((row) => row.actionName === "auto_accept_task"),
      ).toHaveLength(1);
    },
  );

  it.each(["outside radius", "no consent"] as const)(
    "rechecks the alternate after driver rejection with %s",
    async (change) => {
      const { mobility, orderId, executor, registry, settings } =
        await pairedDrivers();
      const offer = await executor.requestDispatch(orderId);
      vi.setSystemTime(Date.now() + 1000);
      if (change === "outside radius") {
        await registry.recordDriverLocation({
          driverId,
          lat: pickup.lat + 0.02,
          lng: pickup.lng,
          accuracyM: 10,
        });
        await settings.updateSettings(driverId, { maxAcceptRadius: 1 });
      } else {
        await settings.updateSettings(driverId, {
          autoAcceptByPlatform: { owned: false },
        });
      }
      await mobility.rejectDriverTask(offer.taskId!, {
        reasonCode: "declined",
      });
      expect(executor.getInMemReservations().map((row) => row.status)).toEqual(
        change === "outside radius"
          ? ["released", "released"]
          : ["released", "released", "held", "held"],
      );
      expect(
        mobility
          .getDriverTasksForOrder(orderId)
          .filter((t) => t.driverId === driverId)
          .map((t) => t.status),
      ).toEqual(change === "outside radius" ? [] : ["pending_acceptance"]);
    },
  );

  it.each(["reject", "timeout"] as const)(
    "does not retry a manual %s",
    async (action) => {
      const { mobility, orderId, executor } = await pairedDrivers();
      const { dispatchJobId } = await mobility.dispatchOrder(orderId, {
        mode: "auto",
      });
      const task = await mobility.assignDispatch({
        dispatchJobId,
        driverId: firstDriver,
        vehicleId: "veh-demo-001",
      });
      if (action === "reject")
        await mobility.rejectDriverTask(task.taskId, {
          reasonCode: "declined",
        });
      else {
        vi.setSystemTime(
          Date.parse(
            mobility.requireAssignment(task.assignmentId).acceptanceDeadline!,
          ) + 1,
        );
        expect(await mobility.runDispatchSchedulerSweep()).toMatchObject({
          acceptanceTimeouts: 1,
          failures: 0,
        });
      }
      expect(mobility.getDriverTasksForOrder(orderId)).toHaveLength(1);
      expect(executor.getOutboxRecords()).toEqual([]);
    },
  );
});

it("does not consume a valid scheduler retry when a premature timer names a different deadline", async () => {
  const { executor, mobility, orderId } = await pairedDrivers();
  const offer = await executor.requestDispatch(orderId);
  const stale = await executor.handleOfferTimeout({
    orderId,
    targetJobId: offer.dispatchJobId,
    targetAssignmentId: offer.assignmentId!,
    assignmentVersion: offer.round,
    round: offer.round,
    acceptanceDeadline: new Date(Date.now() - 1).toISOString(),
  });
  expect(stale.outcome).toBe("superseded_or_no_op");
  expect(mobility.getDriverTask(offer.taskId!).status).toBe(
    "pending_acceptance",
  );
  vi.setSystemTime(Date.parse(offer.acceptanceDeadline!) + 1);
  expect(await mobility.runDispatchSchedulerSweep()).toMatchObject({
    acceptanceTimeouts: 1,
    failures: 0,
  });
  expect(mobility.getOrder(orderId).status).toBe("driver_accepted");
});

describe("settings readback across instances", () => {
  async function peers() {
    const me = {
      realm: "driver",
      actorId: driverId,
    } as BootstrapRequestIdentity;
    const records = new Map<string, string>();
    let unavailable = false;
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (!params)
        return { rows: [...records.values()].map((record) => ({ record })) };
      if (sql.includes("INSERT INTO ops.phase1_driver_settings")) {
        const [id, , record] = params as string[];
        records.set(id!, record!);
        return { rows: [{ record }] };
      }
      if (unavailable) throw new Error("settings read failed");
      expect(sql).toContain("FROM ops.phase1_driver_settings");
      return {
        rows: (params[0] as string[])
          .filter((id) => records.has(id))
          .map((id) => ({ driver_id: id, record: records.get(id) })),
      };
    });
    const peer = async () => {
      const settings = new DriverSettingsService(
        new AuditNotificationService(),
        new DriverSettingsRepository({
          isEnabled: () => true,
          query,
        } as unknown as DatabaseService),
      );
      await settings.onModuleInit();
      return { settings, api: new DriverSettingsController(settings) };
    };
    const a = await peer();
    const b = await peer();
    return {
      me,
      a,
      b,
      failReads: () => {
        unavailable = true;
      },
    };
  }

  it("returns the same consent and radius for dispatch and both driver GET routes", async () => {
    const { me, a, b } = await peers();
    for (const [writer, reader, owned, maxAcceptRadius] of [
      [a, b, true, 1],
      [b, a, false, 7],
    ] as const) {
      const patch = { autoAcceptByPlatform: { owned }, maxAcceptRadius };
      const saved = (await writer.api.updateSettings(driverId, patch, me)).data;
      expect(saved).toMatchObject(patch);
      expect(
        (await reader.settings.readForDispatch([driverId])).get(driverId),
      ).toEqual(saved);
      expect((await reader.api.getSettings(driverId, me)).data).toEqual(saved);
      expect((await reader.api.listAll(me)).data.items).toEqual([saved]);
    }
  });

  it("propagates failed reads instead of returning a cached opt-in or defaults", async () => {
    const { me, a, b, failReads } = await peers();
    await a.api.updateSettings(
      driverId,
      { autoAcceptByPlatform: { owned: true } },
      me,
    );
    failReads();
    for (const { api } of [a, b]) {
      await expect(
        Promise.resolve(api.getSettings(driverId, me)),
      ).rejects.toThrow("settings read failed");
      await expect(Promise.resolve(api.listAll(me))).rejects.toThrow(
        "settings read failed",
      );
      expect(() => api.getSettings(firstDriver, me)).toThrow();
    }
  });
});
