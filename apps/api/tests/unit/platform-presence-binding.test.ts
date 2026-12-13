import { PATH_METADATA } from "@nestjs/common/constants";
import { describe, expect, it, vi } from "vitest";

import type { BootstrapRequestIdentity } from "../../src/common/auth";
import type { DatabaseService } from "../../src/common/db";
import type { DriverLeaveService } from "../../src/modules/driver-leave/driver-leave.service";
import { SandboxAdapter } from "../../src/modules/forwarder/sandbox.adapter";
import { PlatformPresenceController } from "../../src/modules/platform-presence/platform-presence.controller";
import { PlatformPresenceRepository } from "../../src/modules/platform-presence/platform-presence.repository";
import { PlatformPresenceService } from "../../src/modules/platform-presence/platform-presence.service";

const driver: BootstrapRequestIdentity = {
  authMode: "bootstrap_headers",
  actorType: "driver_user",
  actorId: "driver-binding-001",
  realm: "driver",
  tenantId: null,
  roleFamilies: [],
  roles: [],
  scopes: ["driver:read", "driver:write"],
};

function makeController(sandboxAdapter?: SandboxAdapter) {
  const service = new PlatformPresenceService(
    undefined,
    undefined,
    undefined,
    sandboxAdapter,
  );
  return { service, controller: new PlatformPresenceController(service) };
}

describe("Driver platform binding gap at the origin/dev baseline", () => {
  it("has no persisted record, so the backend-owned 'not_bound' state used to be invisible", async () => {
    const { controller } = makeController(new SandboxAdapter());
    const summary = await controller.getSummary(driver);
    // Before this change, PlatformPresenceService.summary() only ever
    // returned rows the driver already had presence data for: a brand new
    // driver got `presences: []`, with no way to see or act on the
    // sandbox platform at all. Now `presences` stays empty (so shift/home
    // availability never treats an unbound catalog entry as pending), while
    // `bindablePlatforms` advertises the self-service bindable catalog.
    expect(summary.data.presences).toEqual([]);
    expect(summary.data.bindablePlatforms).toContainEqual(
      expect.objectContaining({
        platformCode: "forwarder_sandbox",
        accountId: null,
        bindingState: "not_bound",
      }),
    );
  });

  it("registers dedicated bind/unbind route handlers rather than requiring online as a substitute", () => {
    const prototype = PlatformPresenceController.prototype;
    const routes = Object.values(Object.getOwnPropertyDescriptors(prototype))
      .filter(({ value }) => typeof value === "function")
      .map(({ value }) => Reflect.getMetadata(PATH_METADATA, value))
      .filter(Boolean);
    expect(routes).toEqual(expect.arrayContaining(["bind", "unbind"]));
  });

  it("rejects an online request before a sandbox account is bound", async () => {
    const { controller } = makeController(new SandboxAdapter());
    await expect(
      controller.setOnline(driver, { platformCode: "forwarder_sandbox" }),
    ).rejects.toMatchObject({ status: 409, code: "PLATFORM_ACCOUNT_NOT_BOUND" });
  });
});

describe("PlatformPresenceService account binding", () => {
  it("binds a sandbox account through the real SandboxAdapter and reports bound_offline", async () => {
    const { service } = makeController(new SandboxAdapter());
    const bound = await service.bindAccount(
      "driver-bind-001",
      "forwarder_sandbox",
      null,
    );
    expect(bound.accountId).toBe("sandbox-driver-bind-001");
    expect(bound.bindingState).toBe("bound_offline");
  });

  it("rejects binding a platform with no confirmed adapter", async () => {
    const { service } = makeController(new SandboxAdapter());
    await expect(
      service.bindAccount("driver-bind-002", "uber", null),
    ).rejects.toMatchObject({
      status: 400,
      code: "PLATFORM_BINDING_UNSUPPORTED",
    });
  });

  it("lets a bound driver go online and reports bound_online", async () => {
    const { service } = makeController(new SandboxAdapter());
    await service.bindAccount("driver-bind-003", "forwarder_sandbox", null);
    const online = await service.setOnline("driver-bind-003", "forwarder_sandbox");
    expect(online.bindingState).toBe("bound_online");
  });

  it("rejects unbinding a platform with no bound account", async () => {
    const { service } = makeController(new SandboxAdapter());
    await expect(
      service.unbindAccount("driver-unbind-001", "forwarder_sandbox"),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_ACCOUNT_NOT_BOUND",
    });
  });

  it("unbinds a bound, online account back to not_bound and forces it offline", async () => {
    const { service } = makeController(new SandboxAdapter());
    await service.bindAccount("driver-unbind-002", "forwarder_sandbox", null);
    await service.setOnline("driver-unbind-002", "forwarder_sandbox");
    const unbound = await service.unbindAccount(
      "driver-unbind-002",
      "forwarder_sandbox",
    );
    expect(unbound).toMatchObject({
      accountId: null,
      status: "offline",
      bindingState: "not_bound",
    });

    // Going online again is rejected until the driver re-binds.
    await expect(
      service.setOnline("driver-unbind-002", "forwarder_sandbox"),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("derives reauth_required from an expiring token on an already-bound account", async () => {
    const { service } = makeController(new SandboxAdapter());
    const bound = await service.bindAccount(
      "driver-state-001",
      "forwarder_sandbox",
      "acct-state-001",
    );
    expect(bound.accountId).toBe("acct-state-001");

    const reauth = await service.setOnline(
      "driver-state-001",
      "forwarder_sandbox",
      new Date(Date.now() + 1000).toISOString(), // expires almost immediately
    );
    expect(reauth.bindingState).toBe("reauth_required");
  });

  it("derives suspended from the driver-leave eligibility overlay", async () => {
    const onLeave = {
      isDriverOnLeave: async () => true,
      assertDriverCanGoOnline: async () => {},
    } as unknown as DriverLeaveService;
    const service = new PlatformPresenceService(
      undefined,
      undefined,
      onLeave,
      new SandboxAdapter(),
    );
    await service.bindAccount("driver-state-002", "forwarder_sandbox", null);
    const summary = await service.summary("driver-state-002");
    expect(summary.presences).toContainEqual(
      expect.objectContaining({
        platformCode: "forwarder_sandbox",
        bindingState: "suspended",
      }),
    );
  });

  it("derives degraded from forwarder adapter health on an already-bound account", async () => {
    const forwarderService = {
      listAdapterHealth: () => [
        {
          platformCode: "forwarder_sandbox",
          status: "degraded",
          reason: "credential_expiring",
          credentialStatus: "expiring",
          authStatus: "authenticated",
          webhookStatus: "healthy",
          rateLimitStatus: "ok",
          lastError: null,
          lastCheckedAt: "2026-12-12T00:00:00Z",
          capabilitySummary: {
            mode: "hybrid",
            productionStatus: "production_ready",
            supportsInboundWebhook: true,
            supportsOutboundActions: true,
            supportedWebhookEvents: [],
            notes: [],
          },
        },
      ],
    };
    const service = new PlatformPresenceService(
      undefined,
      forwarderService as never,
      undefined,
      new SandboxAdapter(),
    );
    await service.bindAccount("driver-state-003", "forwarder_sandbox", null);
    const summary = await service.summary("driver-state-003");
    expect(summary.presences).toContainEqual(
      expect.objectContaining({
        platformCode: "forwarder_sandbox",
        bindingState: "degraded",
      }),
    );
  });

  it("does not block fleet dispatch eligibility for not_bound virtual rows", async () => {
    const { service } = makeController(new SandboxAdapter());
    // A driver who has never bound anything has no stored presence rows at
    // all; summaryWithBindableCatalog only synthesizes a display row and
    // must not create a persisted record that could block owned dispatch.
    await service.summaryWithBindableCatalog("driver-no-block-001");
    expect(
      await service.findDispatchBlockingPresence("driver-no-block-001"),
    ).toBeNull();
    expect(
      await service.listForDriver("driver-no-block-001"),
    ).toEqual([]);
  });

  it("never lets a real, bound sandbox account block owned-fleet dispatch -- not offline, not a stale heartbeat, not busy", async () => {
    // Retry finding #1: forwarder_sandbox is a non-production test harness
    // (docs/02-architecture/forwarder-sandbox-provider.md) and must not
    // gate owned-fleet dispatch the way a real bound platform does.
    const { service } = makeController(new SandboxAdapter());
    const driverId = "driver-sandbox-dispatch-001";
    await service.bindAccount(driverId, "forwarder_sandbox", null);

    // Freshly bound: offline, with a bound account -- a real platform in
    // this state would block dispatch with reason "offline".
    expect(await service.findDispatchBlockingPresence(driverId)).toBeNull();

    await service.setOnline(driverId, "forwarder_sandbox");
    expect(await service.findDispatchBlockingPresence(driverId)).toBeNull();

    // Force the heartbeat stale without a new write -- a real platform in
    // this state would block dispatch with reason "heartbeat_expired".
    const record = (await service.listForDriver(driverId))[0]!;
    record.lastHeartbeatAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    expect(await service.findDispatchBlockingPresence(driverId)).toBeNull();

    // Busy on a real platform always blocks regardless of account; the
    // sandbox must still be excluded entirely.
    await service.setBusy(driverId, "forwarder_sandbox");
    expect(await service.findDispatchBlockingPresence(driverId)).toBeNull();
  });

  it("does not let a concurrent online resurrect an account that unbind already cleared", async () => {
    // Retry finding #2: bindAccount -> {unbind, online} concurrently on the
    // same (driverId, platformCode) through the real controller/service
    // instance used by the Driver App's two entry points. The two calls
    // are registered on the per-key queue in call order (unbind first,
    // then online), so online must see the post-unbind state and be
    // rejected, not a stale pre-unbind snapshot that would resurrect the
    // cleared account.
    const { controller } = makeController(new SandboxAdapter());
    const platformCode = "forwarder_sandbox" as const;
    const bound = await controller.bindAccount(driver, { platformCode });

    const [unbindResult, onlineResult] = await Promise.allSettled([
      controller.unbindAccount(driver, {
        platformCode,
        expectedAccountId: bound.data.accountId,
        expectedBindingEpoch: bound.data.bindingEpoch,
        reason: "併發解綁測試",
      }),
      controller.setOnline(driver, {
        platformCode,
        expectedAccountId: bound.data.accountId,
        expectedBindingEpoch: bound.data.bindingEpoch,
      }),
    ]);

    expect(unbindResult.status).toBe("fulfilled");
    expect(onlineResult.status).toBe("rejected");
    if (onlineResult.status === "rejected") {
      expect(onlineResult.reason).toMatchObject({
        status: 409,
        code: "PLATFORM_ACCOUNT_NOT_BOUND",
      });
    }

    const summary = await controller.getSummary(driver);
    expect(summary.data.presences).toEqual([]);
    const record = summary.data.bindablePlatforms?.find(
      (p: { platformCode: string }) => p.platformCode === platformCode,
    );
    expect(record).toMatchObject({
      accountId: null,
      status: "offline",
      bindingState: "not_bound",
    });
  });

  it("derives reauth_required live from tokenExpiresAt on every read without a new write, and a rebind of the same account does not reset it", async () => {
    // Retry finding #5: rebinding an already-bound account used to
    // hardcode reauthRequired back to false while still preserving the
    // old tokenExpiresAt, and the binding state was computed from that
    // stored flag instead of the live expiry -- so neither a rebind nor
    // the clock crossing into the reauth window (without any new write)
    // changed what GET reported.
    vi.useFakeTimers();
    try {
      const start = new Date("2026-12-01T00:00:00Z");
      vi.setSystemTime(start);
      const { service } = makeController(new SandboxAdapter());
      const driverId = "driver-reauth-live-001";
      const expiresAt = new Date(
        start.getTime() + 73 * 60 * 60 * 1000,
      ).toISOString();

      await service.bindAccount(driverId, "forwarder_sandbox", "acct-reauth-001");
      const online = await service.setOnline(
        driverId,
        "forwarder_sandbox",
        expiresAt,
      );
      // 73h out: outside the 72h reauth window.
      expect(online.bindingState).toBe("bound_online");

      const rebound = await service.bindAccount(
        driverId,
        "forwarder_sandbox",
        "acct-reauth-001",
      );
      expect(rebound.tokenExpiresAt).toBe(expiresAt);
      expect(rebound.bindingState).toBe("bound_online");

      // No further write at all; only the clock crosses into the 72h
      // window. The very next read must flip to reauth_required.
      vi.setSystemTime(new Date(start.getTime() + 2 * 60 * 60 * 1000));
      const summary = await service.summary(driverId);
      expect(summary.presences[0]).toMatchObject({
        bindingState: "reauth_required",
        reauthRequired: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects unbinding a platform with no confirmed adapter, consistent with bind, and leaves the existing record untouched", async () => {
    // Retry finding #6: a pre-existing bound record for a platform with no
    // confirmed adapter (e.g. a legacy row, reproduced here the same way
    // platform-presence.service.test.ts's own fixture does: writing
    // accountId directly on the in-memory record) must be rejected by
    // unbind exactly like bindAccount already rejects binding it.
    const { service, controller } = makeController(new SandboxAdapter());
    await service.setOnline(driver.actorId!, "uber");
    const before = (await service.listForDriver(driver.actorId!)).find(
      (r) => r.platformCode === "uber",
    )!;
    before.accountId = "uber-account";

    await expect(
      controller.unbindAccount(driver, { platformCode: "uber" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "PLATFORM_BINDING_UNSUPPORTED",
    });

    const after = (await service.listForDriver(driver.actorId!)).find(
      (r) => r.platformCode === "uber",
    )!;
    expect(after.accountId).toBe("uber-account");
  });

  it("derives incident_hold from an active, unlifted, unexpired non-leave suppression, distinct from DRIVER_ON_LEAVE, clearing on lift/expiry without affecting another driver", async () => {
    // Retry finding #4 (unit-level, with the real resolveSuspensionContext/
    // computeBindingState code path exercised against a stubbed repository
    // boundary; the hosted-PG integration against the real
    // ops.phase1_driver_matching_suppressions table and real
    // ops.phase1_incidents FK is platform-presence-binding.pg.test.ts).
    let heldFor: string | null = "driver-incident-live-001";
    const repo = {
      isEnabled: () => false,
      hasActiveIncidentHold: async (driverId: string) => driverId === heldFor,
    };
    const service = new PlatformPresenceService(
      repo as never,
      undefined,
      undefined,
      new SandboxAdapter(),
    );

    await service.bindAccount("driver-incident-live-001", "forwarder_sandbox", null);
    await service.bindAccount("driver-incident-live-002", "forwarder_sandbox", null);

    let summary = await service.summary("driver-incident-live-001");
    expect(summary.presences[0]).toMatchObject({ bindingState: "incident_hold" });

    // Another driver with no suppression is unaffected.
    const other = await service.summary("driver-incident-live-002");
    expect(other.presences[0]).toMatchObject({ bindingState: "bound_offline" });

    // Lifted/expired (repo now reports no active hold): cleared.
    heldFor = null;
    summary = await service.summary("driver-incident-live-001");
    expect(summary.presences[0]).toMatchObject({ bindingState: "bound_offline" });
  });
});

describe("PlatformPresenceController.getSummary ops/driver differentiation", () => {
  it("does not send the driver-only bindable-catalog not_bound row to an ops/system caller", async () => {
    // Retry finding #7 (backend half): a synthesized not_bound row is a
    // Driver App self-service affordance only. An ops/system caller must
    // see exactly what is on file, so its own fallback logic (counting
    // presences) is not fooled into thinking a never-bound driver has a
    // binding.
    const { controller } = makeController(new SandboxAdapter());
    const opsIdentity: BootstrapRequestIdentity = {
      authMode: "bootstrap_headers",
      actorType: "ops_user",
      actorId: "ops-001",
      realm: "ops",
      tenantId: null,
      roleFamilies: [],
      roles: [],
      scopes: ["driver:read"],
    };

    const driverView = await controller.getSummary(
      driver,
      undefined,
      undefined,
    );
    expect(driverView.data.presences).toEqual([]);
    expect(driverView.data.bindablePlatforms).toContainEqual(
      expect.objectContaining({
        platformCode: "forwarder_sandbox",
        bindingState: "not_bound",
      }),
    );

    const opsView = await controller.getSummary(
      opsIdentity,
      driver.actorId!,
      undefined,
    );
    expect(opsView.data.presences).toEqual([]);
    expect(opsView.data.bindablePlatforms).toBeUndefined();
  });

  it("keeps ops summary empty after bindAccount -> unbindAccount instead of returning an unbound row", async () => {
    const { controller } = makeController(new SandboxAdapter());
    const opsIdentity: BootstrapRequestIdentity = {
      authMode: "bootstrap_headers",
      actorType: "ops_user",
      actorId: "ops-002",
      realm: "ops",
      tenantId: null,
      roleFamilies: [],
      roles: [],
      scopes: ["driver:read"],
    };

    const bound = await controller.bindAccount(driver, {
      platformCode: "forwarder_sandbox",
    });
    const boundOpsView = await controller.getSummary(
      opsIdentity,
      driver.actorId!,
      undefined,
    );
    expect(boundOpsView.data.presences).toHaveLength(1);
    expect(boundOpsView.data.presences[0]).toMatchObject({
      platformCode: "forwarder_sandbox",
      accountId: `sandbox-${driver.actorId}`,
      bindingState: "bound_offline",
    });

    await controller.unbindAccount(driver, {
      platformCode: "forwarder_sandbox",
      expectedAccountId: bound.data.accountId,
      expectedBindingEpoch: bound.data.bindingEpoch,
      reason: "測試解綁",
    });
    const unboundOpsView = await controller.getSummary(
      opsIdentity,
      driver.actorId!,
      undefined,
    );
    expect(unboundOpsView.data.presences).toEqual([]);
  });
});

describe("PR #3875 review findings regression suite", () => {
  it("Finding 1: blocks order acceptance and unifies eligibility across incident_hold, on-leave suspended, and lift/end", async () => {
    let incidentHeld = false;
    let onLeave = false;
    const repo = {
      isEnabled: () => false,
      hasActiveIncidentHold: async () => incidentHeld,
    };
    const leaveService = {
      isDriverOnLeave: async () => onLeave,
      assertDriverCanGoOnline: async () => {},
    } as unknown as DriverLeaveService;
    const service = new PlatformPresenceService(
      repo as never,
      undefined,
      leaveService,
      new SandboxAdapter(),
    );
    const controller = new PlatformPresenceController(service);

    const bound = await controller.bindAccount(driver, {
      platformCode: "forwarder_sandbox",
    });
    expect(bound.data).toMatchObject({
      bindingState: "bound_offline",
      eligibility: "eligible",
      canReceiveOrders: false,
    });

    const online = await controller.setOnline(driver, {
      platformCode: "forwarder_sandbox",
      expectedAccountId: bound.data.accountId,
      expectedBindingEpoch: bound.data.bindingEpoch,
    });
    expect(online.data).toMatchObject({
      bindingState: "bound_online",
      status: "online",
      eligibility: "eligible",
      canReceiveOrders: true,
    });

    // Enable incident hold: must suppress order acceptance and eligibility consistently
    incidentHeld = true;
    const heldSummary = await controller.getSummary(driver);
    const heldRecord = heldSummary.data.presences.find(
      (p) => p.platformCode === "forwarder_sandbox",
    );
    expect(heldRecord).toMatchObject({
      bindingState: "incident_hold",
      status: "online",
      eligibility: "ineligible",
      canReceiveOrders: false,
    });

    // Lift incident hold: original eligibility and bound_online state must be restored
    incidentHeld = false;
    const liftedSummary = await controller.getSummary(driver);
    const liftedRecord = liftedSummary.data.presences.find(
      (p) => p.platformCode === "forwarder_sandbox",
    );
    expect(liftedRecord).toMatchObject({
      bindingState: "bound_online",
      status: "online",
      eligibility: "eligible",
      canReceiveOrders: true,
    });

    // On leave: bind/mutation response and GET must agree on suspended + ineligible + canReceiveOrders: false
    onLeave = true;
    const leaveBind = await controller.bindAccount(driver, {
      platformCode: "forwarder_sandbox",
    });
    const leaveSummary = await controller.getSummary(driver);
    const leaveRecord = leaveSummary.data.presences.find(
      (p) => p.platformCode === "forwarder_sandbox",
    );
    expect(leaveBind.data).toMatchObject({
      bindingState: "suspended",
      eligibility: "ineligible",
      canReceiveOrders: false,
    });
    expect(leaveRecord).toMatchObject({
      bindingState: "suspended",
      eligibility: "ineligible",
      canReceiveOrders: false,
    });

    // Leave ends: restored without permanent mutation of stored eligibility
    onLeave = false;
    const restoredSummary = await controller.getSummary(driver);
    expect(
      restoredSummary.data.presences.find(
        (p) => p.platformCode === "forwarder_sandbox",
      ),
    ).toMatchObject({
      bindingState: "bound_online",
      eligibility: "eligible",
      canReceiveOrders: true,
    });
  });

  it("Finding 2: isolates unbound setBusy/legacy online rows, rejects un-unbound account switching, preserves ineligible on same-account rebind, and retains reauthRequired without tokenExpiresAt", async () => {
    // 2a. Unbound sandbox setBusy/setOffline must reject instead of writing a row that pollutes first bind
    const { service, controller } = makeController(new SandboxAdapter());
    await expect(
      controller.setBusy(driver, { platformCode: "forwarder_sandbox" }),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_ACCOUNT_NOT_BOUND",
    });
    await expect(
      controller.setOffline(driver, { platformCode: "forwarder_sandbox" }),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_ACCOUNT_NOT_BOUND",
    });
    const cleanBind = await controller.bindAccount(driver, {
      platformCode: "forwarder_sandbox",
    });
    expect(cleanBind.data).toMatchObject({
      bindingState: "bound_offline",
      status: "offline",
      canReceiveOrders: false,
    });

    // 2b. Pre-existing legacy unbound online row with stale heartbeat must not make first bind bound_online
    const legacyDriverId = "driver-legacy-unbound-001";
    const legacyService = new PlatformPresenceService(
      undefined,
      undefined,
      undefined,
      new SandboxAdapter(),
    );
    const legacyBucket = (
      legacyService as unknown as {
        memory: Map<string, Map<string, Record<string, unknown>>>;
      }
    ).memory;
    legacyBucket.set(
      legacyDriverId,
      new Map([
        [
          "forwarder_sandbox",
          {
            driverId: legacyDriverId,
            platformCode: "forwarder_sandbox",
            accountId: null,
            status: "online",
            eligibility: "eligible",
            tokenExpiresAt: "2020-01-01T00:00:00Z",
            reauthRequired: true,
            lastOnlineAt: "2020-01-01T00:00:00Z",
            lastOfflineAt: null,
            lastHeartbeatAt: "2020-01-01T00:00:00Z",
            updatedAt: "2020-01-01T00:00:00Z",
          },
        ],
      ]),
    );
    const legacyBind = await legacyService.bindAccount(
      legacyDriverId,
      "forwarder_sandbox",
      "acct-legacy-001",
    );
    expect(legacyBind).toMatchObject({
      accountId: "acct-legacy-001",
      status: "offline",
      bindingState: "bound_offline",
      lastHeartbeatAt: null,
      tokenExpiresAt: null,
      reauthRequired: false,
      canReceiveOrders: false,
    });

    // 2c. Switching accounts bind(A) -> online(expiry) -> bind(B) must reject while A is bound,
    // and after unbind, bind(B) starts fresh without inheriting A's online/heartbeat/expiry
    const switchDriverId = "driver-switch-001";
    const futureExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    await service.bindAccount(switchDriverId, "forwarder_sandbox", "acct-A");
    await service.setOnline(switchDriverId, "forwarder_sandbox", futureExpiry);
    await expect(
      service.bindAccount(switchDriverId, "forwarder_sandbox", "acct-B"),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_ACCOUNT_ALREADY_BOUND",
    });
    await service.unbindAccount(switchDriverId, "forwarder_sandbox");
    const boundB = await service.bindAccount(
      switchDriverId,
      "forwarder_sandbox",
      "acct-B",
    );
    expect(boundB).toMatchObject({
      accountId: "acct-B",
      status: "offline",
      bindingState: "bound_offline",
      tokenExpiresAt: null,
      lastHeartbeatAt: null,
      canReceiveOrders: false,
    });

    // 2d. Same-account rebind must preserve existing ineligible restriction
    const restrictedDriverId = "driver-restricted-001";
    await service.bindAccount(
      restrictedDriverId,
      "forwarder_sandbox",
      "acct-restricted",
    );
    const restrictedRow = (await service.listForDriver(restrictedDriverId))[0]!;
    restrictedRow.eligibility = "ineligible";
    const reboundRestricted = await service.bindAccount(
      restrictedDriverId,
      "forwarder_sandbox",
      "acct-restricted",
    );
    expect(reboundRestricted).toMatchObject({
      accountId: "acct-restricted",
      eligibility: "ineligible",
      bindingState: "suspended",
      canReceiveOrders: false,
    });

    // 2e. reauthRequired=true with tokenExpiresAt=null must be preserved on read, same-account rebind, and offline/busy/heartbeat
    const reauthDriverId = "driver-reauth-flag-001";
    await service.bindAccount(
      reauthDriverId,
      "forwarder_sandbox",
      "acct-reauth-flag",
    );
    const reauthRow = (await service.listForDriver(reauthDriverId))[0]!;
    reauthRow.reauthRequired = true;
    reauthRow.tokenExpiresAt = null;
    const readSummary = await service.summary(reauthDriverId);
    expect(readSummary.presences[0]).toMatchObject({
      reauthRequired: true,
      bindingState: "reauth_required",
      canReceiveOrders: false,
    });
    const reboundReauth = await service.bindAccount(
      reauthDriverId,
      "forwarder_sandbox",
      "acct-reauth-flag",
    );
    expect(reboundReauth).toMatchObject({
      reauthRequired: true,
      bindingState: "reauth_required",
      canReceiveOrders: false,
    });
    const offlineReauth = await service.setOffline(
      reauthDriverId,
      "forwarder_sandbox",
    );
    expect(offlineReauth).toMatchObject({
      reauthRequired: true,
      bindingState: "reauth_required",
      canReceiveOrders: false,
    });
    const refreshedOnline = await service.setOnline(
      reauthDriverId,
      "forwarder_sandbox",
      futureExpiry,
    );
    expect(refreshedOnline).toMatchObject({
      reauthRequired: false,
      bindingState: "bound_online",
      canReceiveOrders: true,
    });
  });

  it("Finding 3a: prevents cross-instance shared-memory unbind vs setOnline/setOffline/setBusy/recordHeartbeat races", async () => {
    const adapter = new SandboxAdapter();
    const s1 = new PlatformPresenceService(undefined, undefined, undefined, adapter);
    const s2 = new PlatformPresenceService(undefined, undefined, undefined, adapter);
    (s2 as unknown as { memory: unknown }).memory = (
      s1 as unknown as { memory: unknown }
    ).memory;

    const c1 = new PlatformPresenceController(s1);
    const c2 = new PlatformPresenceController(s2);
    const body = { platformCode: "forwarder_sandbox" as const };

    // Race unbind vs setOnline
    const boundForOn = await c1.bindAccount(driver, body);
    const cmdOn = {
      ...body,
      expectedAccountId: boundForOn.data.accountId,
      expectedBindingEpoch: boundForOn.data.bindingEpoch,
    };
    const [u1, on2] = await Promise.allSettled([
      c1.unbindAccount(driver, { ...cmdOn, reason: "併發解綁" }),
      c2.setOnline(driver, cmdOn),
    ]);
    expect(u1.status).toBe("fulfilled");
    expect(on2.status).toBe("rejected");
    const summaryAfterOnRace = await c1.getSummary(driver);
    expect(summaryAfterOnRace.data.presences).toEqual([]);
    expect(summaryAfterOnRace.data.bindablePlatforms?.[0]).toMatchObject({
      accountId: null,
      status: "offline",
      bindingState: "not_bound",
    });

    // Race unbind vs setOffline
    const boundForOff = await c1.bindAccount(driver, body);
    const cmdOff = {
      ...body,
      expectedAccountId: boundForOff.data.accountId,
      expectedBindingEpoch: boundForOff.data.bindingEpoch,
    };
    const [u2, off2] = await Promise.allSettled([
      c1.unbindAccount(driver, { ...cmdOff, reason: "併發解綁" }),
      c2.setOffline(driver, cmdOff),
    ]);
    expect(u2.status).toBe("fulfilled");
    expect(off2.status).toBe("rejected");
    expect((await c1.getSummary(driver)).data.bindablePlatforms?.[0]).toMatchObject({
      accountId: null,
      status: "offline",
      bindingState: "not_bound",
    });

    // Race unbind vs setBusy
    const boundForBusy = await c1.bindAccount(driver, body);
    const [u3, busy2] = await Promise.allSettled([
      c1.unbindAccount(driver, {
        ...body,
        expectedAccountId: boundForBusy.data.accountId,
        expectedBindingEpoch: boundForBusy.data.bindingEpoch,
        reason: "併發解綁",
      }),
      c2.setBusy(driver, body),
    ]);
    expect(u3.status).toBe("fulfilled");
    expect(busy2.status).toBe("rejected");
    expect((await c1.getSummary(driver)).data.bindablePlatforms?.[0]).toMatchObject({
      accountId: null,
      status: "offline",
      bindingState: "not_bound",
    });

    // Race unbind vs recordHeartbeat
    const boundForHb = await c1.bindAccount(driver, body);
    const [u4, hb2] = await Promise.allSettled([
      c1.unbindAccount(driver, {
        ...body,
        expectedAccountId: boundForHb.data.accountId,
        expectedBindingEpoch: boundForHb.data.bindingEpoch,
        reason: "併發解綁",
      }),
      c2.recordHeartbeat(driver, body),
    ]);
    expect(u4.status).toBe("fulfilled");
    expect(hb2.status).toBe("fulfilled");
    if (hb2.status === "fulfilled") {
      expect(hb2.value.data).toBeNull();
    }
    expect((await c1.getSummary(driver)).data.bindablePlatforms?.[0]).toMatchObject({
      accountId: null,
      status: "offline",
      bindingState: "not_bound",
      lastHeartbeatAt: null,
    });
  });

  it("Finding 3b: protects persistence against stale cross-instance writes via conditional SQL when setOnline write is delayed after unbind", async () => {
    type StoredRow = {
      driver_id: string;
      platform_code: string;
      account_id: string | null;
      online_status: string;
      eligibility: string;
      token_expires_at: Date | null;
      reauth_required: boolean;
      last_online_at: Date | null;
      last_offline_at: Date | null;
      last_heartbeat_at: Date | null;
      updated_at: Date;
      record: unknown;
    };

    const rows = new Map<string, StoredRow>();
    const writeEvents: Array<{
      op: "insert_upsert" | "update_bound" | "update_unbind";
      accountId: string | null;
      status: string;
      rowCount: number;
    }> = [];

    function executeSql(sql: string, values: readonly unknown[] = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("SELECT") && normalized.includes("FROM ops.phase1_platform_presence")) {
        const driverId = String(values[0]);
        const matched = [...rows.values()].filter((r) => r.driver_id === driverId);
        return { rows: matched, rowCount: matched.length };
      }
      if (normalized.startsWith("INSERT INTO ops.phase1_platform_presence")) {
        const key = `${values[0]}:${values[1]}`;
        const existing = rows.get(key);
        const requiresUnbound = normalized.includes("ON CONFLICT (driver_id, platform_code) DO UPDATE") &&
          normalized.includes("WHERE ops.phase1_platform_presence.account_id IS NULL");
        if (existing && requiresUnbound && existing.account_id?.trim()) {
          writeEvents.push({
            op: "insert_upsert",
            accountId: (values[2] as string | null) ?? null,
            status: String(values[3]),
            rowCount: 0,
          });
          return { rows: [], rowCount: 0 };
        }
        const next: StoredRow = {
          driver_id: String(values[0]),
          platform_code: String(values[1]),
          account_id: (values[2] as string | null) ?? null,
          online_status: String(values[3]),
          eligibility: String(values[4]),
          token_expires_at: (values[5] as Date | null) ?? null,
          reauth_required: Boolean(values[6]),
          last_online_at: (values[7] as Date | null) ?? null,
          last_offline_at: (values[8] as Date | null) ?? null,
          last_heartbeat_at: (values[9] as Date | null) ?? null,
          updated_at: new Date(),
          record: values[10],
        };
        rows.set(key, next);
        writeEvents.push({
          op: "insert_upsert",
          accountId: next.account_id,
          status: next.online_status,
          rowCount: 1,
        });
        return { rows: [next], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE ops.phase1_platform_presence")) {
        const key = `${values[0]}:${values[1]}`;
        const existing = rows.get(key);
        const expectedAccountId = String(values[2]);
        const isUnbind = normalized.includes("account_id = NULL");
        if (!existing || !existing.account_id?.trim() || existing.account_id !== expectedAccountId) {
          const derivedStatus = isUnbind
            ? String(values[3])
            : normalized.includes("online_status = 'online'")
              ? "online"
              : normalized.includes("online_status = 'offline'")
                ? "offline"
                : "busy";
          writeEvents.push({
            op: isUnbind ? "update_unbind" : "update_bound",
            accountId: expectedAccountId,
            status: derivedStatus,
            rowCount: 0,
          });
          return { rows: [], rowCount: 0 };
        }
        const next: StoredRow = isUnbind
          ? {
              ...existing,
              account_id: null,
              online_status: String(values[3]),
              eligibility: String(values[4]),
              token_expires_at: null,
              reauth_required: false,
              last_online_at: existing.last_online_at,
              last_offline_at: (values[5] as Date | null) ?? null,
              last_heartbeat_at: null,
              updated_at: new Date(),
              record: {
                ...(typeof existing.record === "string"
                  ? JSON.parse(existing.record)
                  : (existing.record as Record<string, unknown>)),
                accountId: null,
                status: String(values[3]),
                eligibility: String(values[4]),
                tokenExpiresAt: null,
                reauthRequired: false,
                lastOfflineAt: values[6] ?? null,
                lastHeartbeatAt: null,
                updatedAt: values[7] ?? null,
                _bindingEpoch: null,
                _rowVersion: 0,
              },
            }
          : {
              ...existing,
              online_status: normalized.includes("online_status = 'online'")
                ? "online"
                : normalized.includes("online_status = 'offline'")
                  ? "offline"
                  : "busy",
              updated_at: new Date(),
            };
        rows.set(key, next);
        writeEvents.push({
          op: isUnbind ? "update_unbind" : "update_bound",
          accountId: next.account_id,
          status: next.online_status,
          rowCount: 1,
        });
        return { rows: [next], rowCount: 1 };
      }
      if (normalized.includes("FROM ops.phase1_driver_matching_suppressions")) {
        return { rows: [{ held: false }], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL in probe: ${normalized}`);
    }

    let delayNextInstance2Write = false;
    let instance2WriteArrived!: () => void;
    const instance2WriteArrivedPromise = new Promise<void>((resolve) => {
      instance2WriteArrived = resolve;
    });
    let releaseInstance2Write!: () => void;
    const releaseInstance2WritePromise = new Promise<void>((resolve) => {
      releaseInstance2Write = resolve;
    });

    const db1 = {
      isEnabled: () => true,
      query: async (sql: string, values?: readonly unknown[]) =>
        executeSql(sql, values),
    } as unknown as DatabaseService;

    const db2 = {
      isEnabled: () => true,
      query: async (sql: string, values?: readonly unknown[]) => {
        const isWrite =
          sql.includes("INSERT INTO ops.phase1_platform_presence") ||
          sql.includes("UPDATE ops.phase1_platform_presence");
        if (isWrite && delayNextInstance2Write) {
          delayNextInstance2Write = false;
          instance2WriteArrived();
          await releaseInstance2WritePromise;
        }
        return executeSql(sql, values);
      },
    } as unknown as DatabaseService;

    const adapter = new SandboxAdapter();
    const s1 = new PlatformPresenceService(
      new PlatformPresenceRepository(db1),
      undefined,
      undefined,
      adapter,
    );
    const s2 = new PlatformPresenceService(
      new PlatformPresenceRepository(db2),
      undefined,
      undefined,
      adapter,
    );

    const raceDriver = "driver-db-cross-instance-001";
    await s1.bindAccount(raceDriver, "forwarder_sandbox", "acct-cross-001");

    delayNextInstance2Write = true;
    const onlinePromise = s2.setOnline(raceDriver, "forwarder_sandbox");
    await instance2WriteArrivedPromise;

    // Now instance 1 unbinds while instance 2's write is in-flight after reading the bound row
    const unbound = await s1.unbindAccount(raceDriver, "forwarder_sandbox");
    expect(unbound).toMatchObject({
      accountId: null,
      status: "offline",
      bindingState: "not_bound",
    });

    releaseInstance2Write();
    await expect(onlinePromise).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_ACCOUNT_NOT_BOUND",
    });

    const finalRow = rows.get(`${raceDriver}:forwarder_sandbox`);
    expect(finalRow?.account_id).toBeNull();
    expect(finalRow?.online_status).toBe("offline");
    expect(writeEvents.slice(-2)).toEqual([
      { op: "update_unbind", accountId: null, status: "offline", rowCount: 1 },
      { op: "update_bound", accountId: "acct-cross-001", status: "online", rowCount: 0 },
    ]);
  });

  it("Re-review Finding 1: setOnline without tokenExpiresAt (or null) preserves existing tokenExpiresAt and reauth_required", async () => {
    vi.useFakeTimers();
    try {
      const start = new Date("2026-12-01T00:00:00Z");
      vi.setSystemTime(start);
      const { controller } = makeController(new SandboxAdapter());
      const b = { platformCode: "forwarder_sandbox" as const };
      const expiresAt = new Date(start.getTime() + 73 * 60 * 60 * 1000).toISOString();

      const bound = await controller.bindAccount(driver, b);
      const cmd = {
        ...b,
        expectedAccountId: bound.data.accountId,
        expectedBindingEpoch: bound.data.bindingEpoch,
      };
      await controller.setOnline(driver, { ...cmd, tokenExpiresAt: expiresAt });

      // Advance T+2h into the 72h reauth window.
      vi.setSystemTime(new Date(start.getTime() + 2 * 60 * 60 * 1000));
      const beforeRetry = (await controller.getSummary(driver)).data.presences.find(
        (p) => p.platformCode === "forwarder_sandbox",
      );
      expect(beforeRetry).toMatchObject({
        bindingState: "reauth_required",
        canReceiveOrders: false,
        tokenExpiresAt: expiresAt,
      });

      // Retry setOnline omitting tokenExpiresAt -> must NOT clear tokenExpiresAt or reauth_required.
      const retryOmitted = await controller.setOnline(driver, cmd);
      expect(retryOmitted.data).toMatchObject({
        bindingState: "reauth_required",
        canReceiveOrders: false,
        tokenExpiresAt: expiresAt,
        reauthRequired: true,
      });

      // Retry setOnline with explicit null -> must also preserve existing tokenExpiresAt and reauth_required.
      const retryNull = await controller.setOnline(driver, {
        ...cmd,
        tokenExpiresAt: null,
      });
      expect(retryNull.data).toMatchObject({
        bindingState: "reauth_required",
        canReceiveOrders: false,
        tokenExpiresAt: expiresAt,
        reauthRequired: true,
      });

      // Advance past T+75h (token expired) -> still reauth_required & cannot receive orders.
      vi.setSystemTime(new Date(start.getTime() + 75 * 60 * 60 * 1000));
      const expiredSummary = (await controller.getSummary(driver)).data.presences.find(
        (p) => p.platformCode === "forwarder_sandbox",
      );
      expect(expiredSummary).toMatchObject({
        bindingState: "reauth_required",
        canReceiveOrders: false,
        tokenExpiresAt: expiresAt,
      });

      // Only a genuine non-empty new tokenExpiresAt beyond 72h restores bound_online.
      const renewedExpiry = new Date(start.getTime() + 200 * 60 * 60 * 1000).toISOString();
      const renewed = await controller.setOnline(driver, {
        ...cmd,
        tokenExpiresAt: renewedExpiry,
      });
      expect(renewed.data).toMatchObject({
        bindingState: "bound_online",
        canReceiveOrders: true,
        tokenExpiresAt: renewedExpiry,
        reauthRequired: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("Re-review Finding 2: delayed cross-instance heartbeat cannot revert unbind + same-account rebind back to online/old expiry", async () => {
    type StoredRow = {
      driver_id: string;
      platform_code: string;
      account_id: string | null;
      online_status: string;
      eligibility: string;
      token_expires_at: Date | null;
      reauth_required: boolean;
      last_online_at: Date | null;
      last_offline_at: Date | null;
      last_heartbeat_at: Date | null;
      updated_at: Date;
      record: Record<string, unknown>;
    };

    const rows = new Map<string, StoredRow>();
    const interceptedSql: string[] = [];

    function parseJsonRecord(val: unknown): Record<string, unknown> {
      if (typeof val === "string") {
        return JSON.parse(val) as Record<string, unknown>;
      }
      return (val as Record<string, unknown>) ?? {};
    }

    function executeSql(sql: string, values: readonly unknown[] = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("SELECT") && normalized.includes("FROM ops.phase1_platform_presence")) {
        const driverId = String(values[0]);
        const matched = [...rows.values()].filter((r) => r.driver_id === driverId);
        return { rows: matched, rowCount: matched.length };
      }
      if (normalized.startsWith("INSERT INTO ops.phase1_platform_presence")) {
        const key = `${values[0]}:${values[1]}`;
        const existing = rows.get(key);
        const requiresUnbound = normalized.includes("WHERE ops.phase1_platform_presence.account_id IS NULL");
        if (existing && requiresUnbound && existing.account_id?.trim()) {
          return { rows: [], rowCount: 0 };
        }
        const recObj = parseJsonRecord(values[10]);
        const next: StoredRow = {
          driver_id: String(values[0]),
          platform_code: String(values[1]),
          account_id: (values[2] as string | null) ?? null,
          online_status: String(values[3]),
          eligibility: String(values[4]),
          token_expires_at: (values[5] as Date | null) ?? null,
          reauth_required: Boolean(values[6]),
          last_online_at: (values[7] as Date | null) ?? null,
          last_offline_at: (values[8] as Date | null) ?? null,
          last_heartbeat_at: (values[9] as Date | null) ?? null,
          updated_at: new Date(),
          record: recObj,
        };
        rows.set(key, next);
        return { rows: [next], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE ops.phase1_platform_presence")) {
        interceptedSql.push(normalized);
        const key = `${values[0]}:${values[1]}`;
        const existing = rows.get(key);
        const expectedAccountId = String(values[2]);
        const isUnbind = normalized.includes("account_id = NULL");
        if (!existing || !existing.account_id?.trim() || existing.account_id !== expectedAccountId) {
          return { rows: [], rowCount: 0 };
        }
        const existingEpoch = (existing.record._bindingEpoch as string | null | undefined) ?? null;
        const existingVer = existing.record._rowVersion != null ? String(existing.record._rowVersion) : null;

        if (isUnbind) {
          if (normalized.includes("_bindingEpoch")) {
            const expectedEpoch = (values[8] as string | null) ?? null;
            if (existingEpoch !== expectedEpoch) return { rows: [], rowCount: 0 };
          }
          const next: StoredRow = {
            ...existing,
            account_id: null,
            online_status: String(values[3]),
            eligibility: String(values[4]),
            token_expires_at: null,
            reauth_required: false,
            last_offline_at: (values[5] as Date | null) ?? null,
            last_heartbeat_at: null,
            updated_at: new Date(),
            record: {
              ...existing.record,
              accountId: null,
              status: String(values[3]),
              eligibility: String(values[4]),
              tokenExpiresAt: null,
              reauthRequired: false,
              lastOfflineAt: values[6] ?? null,
              lastHeartbeatAt: null,
              updatedAt: values[7] ?? null,
              _bindingEpoch: null,
              _rowVersion: 0,
            },
          };
          rows.set(key, next);
          return { rows: [next], rowCount: 1 };
        }

        const isHeartbeatOnly = !normalized.includes("online_status =");
        if (isHeartbeatOnly) {
          const expectedEpoch = (values[6] as string | null) ?? null;
          const expectedVer = (values[7] as string | null) ?? null;
          if (existingEpoch !== expectedEpoch || existingVer !== expectedVer) {
            return { rows: [], rowCount: 0 };
          }
          const nextVer = (Number(existing.record._rowVersion ?? 0)) + 1;
          const next: StoredRow = {
            ...existing,
            last_heartbeat_at: (values[3] as Date | null) ?? null,
            reauth_required: existing.reauth_required || Boolean(values[4]),
            updated_at: new Date(),
            record: {
              ...existing.record,
              lastHeartbeatAt: values[5],
              reauthRequired: existing.reauth_required || Boolean(values[4]),
              updatedAt: values[5],
              _rowVersion: nextVer,
            },
          };
          rows.set(key, next);
          return { rows: [next], rowCount: 1 };
        }

        // Atomic column-level updateStatusWhileBound branches.
        const hasExplicitExpiry = normalized.includes("token_expires_at = $4");
        const expectedEpoch = hasExplicitExpiry
          ? ((values[8] as string | null) ?? null)
          : ((values[6] as string | null) ?? null);
        if (normalized.includes("_bindingEpoch") && existingEpoch !== expectedEpoch) {
          return { rows: [], rowCount: 0 };
        }
        const nextVer = (Number(existing.record._rowVersion ?? 0)) + 1;
        if (hasExplicitExpiry) {
          const next: StoredRow = {
            ...existing,
            online_status: "online",
            token_expires_at: (values[3] as Date | null) ?? null,
            reauth_required: Boolean(values[4]),
            last_online_at: (values[5] as Date | null) ?? null,
            last_heartbeat_at: (values[5] as Date | null) ?? null,
            updated_at: new Date(),
            record: {
              ...existing.record,
              status: "online",
              tokenExpiresAt: values[6],
              reauthRequired: Boolean(values[4]),
              lastOnlineAt: values[7],
              lastHeartbeatAt: values[7],
              updatedAt: values[7],
              _bindingEpoch: existingEpoch,
              _rowVersion: nextVer,
            },
          };
          rows.set(key, next);
          return { rows: [next], rowCount: 1 };
        }

        const targetStatus = normalized.includes("online_status = 'online'")
          ? "online"
          : normalized.includes("online_status = 'offline'")
            ? "offline"
            : "busy";
        const cutoff = values[3] as Date;
        const computedReauth =
          existing.reauth_required ||
          (existing.token_expires_at != null && existing.token_expires_at <= cutoff);
        const nowDate = values[4] as Date;
        const nowIso = String(values[5]);
        const next: StoredRow = {
          ...existing,
          online_status: targetStatus,
          reauth_required: computedReauth,
          last_online_at:
            targetStatus === "online"
              ? nowDate
              : targetStatus === "busy"
                ? (existing.last_online_at ?? nowDate)
                : existing.last_online_at,
          last_offline_at:
            targetStatus === "offline" ? nowDate : existing.last_offline_at,
          last_heartbeat_at:
            targetStatus === "offline" ? existing.last_heartbeat_at : nowDate,
          updated_at: new Date(),
          record: {
            ...existing.record,
            status: targetStatus,
            reauthRequired: computedReauth,
            updatedAt: nowIso,
            _bindingEpoch: existingEpoch,
            _rowVersion: nextVer,
          },
        };
        rows.set(key, next);
        return { rows: [next], rowCount: 1 };
      }
      if (normalized.includes("FROM ops.phase1_driver_matching_suppressions")) {
        return { rows: [{ held: false }], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL: ${normalized}`);
    }

    let delayNextInstance2Heartbeat = false;
    let hbArrived!: () => void;
    const hbArrivedPromise = new Promise<void>((r) => { hbArrived = r; });
    let releaseHb!: () => void;
    const releaseHbPromise = new Promise<void>((r) => { releaseHb = r; });

    const db1 = {
      isEnabled: () => true,
      query: async (sql: string, values?: readonly unknown[]) => executeSql(sql, values),
    } as unknown as DatabaseService;
    const db2 = {
      isEnabled: () => true,
      query: async (sql: string, values?: readonly unknown[]) => {
        if (
          delayNextInstance2Heartbeat &&
          sql.includes("UPDATE ops.phase1_platform_presence")
        ) {
          delayNextInstance2Heartbeat = false;
          hbArrived();
          await releaseHbPromise;
        }
        return executeSql(sql, values);
      },
    } as unknown as DatabaseService;

    const adapter = new SandboxAdapter();
    const s1 = new PlatformPresenceService(new PlatformPresenceRepository(db1), undefined, undefined, adapter);
    const s2 = new PlatformPresenceService(new PlatformPresenceRepository(db2), undefined, undefined, adapter);
    const b = { platformCode: "forwarder_sandbox" as const };
    const raceDriver = "driver-rebind-hb-race-001";
    const expiry = new Date(Date.now() + 90 * 60 * 60 * 1000).toISOString();

    await s1.bindAccount(raceDriver, b.platformCode, null);
    await s1.setOnline(raceDriver, b.platformCode, expiry);

    delayNextInstance2Heartbeat = true;
    const hbPromise = s2.recordHeartbeat(raceDriver, b.platformCode);
    await hbArrivedPromise;

    // Instance 1 unbinds then immediately rebinds with the same default sandbox-<driverId> account.
    await s1.unbindAccount(raceDriver, b.platformCode);
    const rebound = await s1.bindAccount(raceDriver, b.platformCode, null);
    expect(rebound.accountId).toBe(`sandbox-${raceDriver}`);
    expect(rebound.bindingState).toBe("bound_offline");

    releaseHb();
    const hbResult = await hbPromise;
    expect(hbResult).toBeNull();

    const finalRow = rows.get(`${raceDriver}:forwarder_sandbox`)!;
    expect(finalRow.online_status).toBe("offline");
    expect(finalRow.token_expires_at).toBeNull();
    expect(finalRow.last_heartbeat_at).toBeNull();
    expect(finalRow.last_online_at).toBeNull();

    // Also verify delayed heartbeat across setOffline cannot resurrect online status.
    await s1.setOnline(raceDriver, b.platformCode, expiry);
    let hb2Arrived!: () => void;
    const hb2ArrivedPromise = new Promise<void>((r) => { hb2Arrived = r; });
    let releaseHb2!: () => void;
    const releaseHb2Promise = new Promise<void>((r) => { releaseHb2 = r; });
    (db2 as unknown as { query: typeof db2.query }).query = async (
      sql: string,
      values?: readonly unknown[],
    ) => {
      if (sql.includes("UPDATE ops.phase1_platform_presence")) {
        hb2Arrived();
        await releaseHb2Promise;
      }
      return executeSql(sql, values);
    };
    const hbPromise2 = s2.recordHeartbeat(raceDriver, b.platformCode);
    await hb2ArrivedPromise;
    await s1.setOffline(raceDriver, b.platformCode);
    releaseHb2();
    expect(await hbPromise2).toBeNull();
    expect(rows.get(`${raceDriver}:forwarder_sandbox`)!.online_status).toBe("offline");

    // Verify delayed setOnline across unbind + same-account rebind is rejected with 409 and leaves fresh bind untouched.
    await s1.setOnline(raceDriver, b.platformCode, expiry);
    let onArrived!: () => void;
    const onArrivedPromise = new Promise<void>((r) => { onArrived = r; });
    let releaseOn!: () => void;
    const releaseOnPromise = new Promise<void>((r) => { releaseOn = r; });
    (db2 as unknown as { query: typeof db2.query }).query = async (
      sql: string,
      values?: readonly unknown[],
    ) => {
      if (sql.includes("UPDATE ops.phase1_platform_presence")) {
        onArrived();
        await releaseOnPromise;
      }
      return executeSql(sql, values);
    };
    const delayedOnPromise = s2.setOnline(raceDriver, b.platformCode, expiry);
    await onArrivedPromise;
    await s1.unbindAccount(raceDriver, b.platformCode);
    await s1.bindAccount(raceDriver, b.platformCode, null);
    releaseOn();
    await expect(delayedOnPromise).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_BINDING_CHANGED",
    });
    const afterOnRebindRow = rows.get(`${raceDriver}:forwarder_sandbox`)!;
    expect(afterOnRebindRow.online_status).toBe("offline");
    expect(afterOnRebindRow.token_expires_at).toBeNull();
    expect(afterOnRebindRow.last_heartbeat_at).toBeNull();
  });

  it("Re-review Finding 6: pre-write suspension query failure fails bind and unbind cleanly without persisting state", async () => {
    let failHoldCheck = false;
    const repo = {
      isEnabled: () => false,
      hasActiveIncidentHold: async () => {
        if (failHoldCheck) {
          failHoldCheck = false;
          throw new Error("incident suppression query failed");
        }
        return false;
      },
    };
    const service = new PlatformPresenceService(
      repo as never,
      undefined,
      undefined,
      new SandboxAdapter(),
    );
    const controller = new PlatformPresenceController(service);
    const b = { platformCode: "forwarder_sandbox" as const };

    // 1) Failure during bindAccount must not persist bound_offline.
    failHoldCheck = true;
    await expect(controller.bindAccount(driver, b)).rejects.toThrow(
      /incident suppression query failed/,
    );
    const afterFailedBindSummary = await controller.getSummary(driver);
    expect(afterFailedBindSummary.data.presences).toEqual([]);
    expect(afterFailedBindSummary.data.bindablePlatforms?.[0]?.accountId ?? null).toBeNull();

    // Retry bind succeeds cleanly.
    const bound = await controller.bindAccount(driver, b);
    expect(bound.data.bindingState).toBe("bound_offline");
    const cmd = {
      ...b,
      expectedAccountId: bound.data.accountId,
      expectedBindingEpoch: bound.data.bindingEpoch,
      reason: "測試解綁失敗回復",
    };

    // 2) Failure during unbindAccount must not persist accountId=null.
    failHoldCheck = true;
    await expect(controller.unbindAccount(driver, cmd)).rejects.toThrow(
      /incident suppression query failed/,
    );
    const afterFailedUnbind = (await controller.getSummary(driver)).data.presences.find(
      (p) => p.platformCode === "forwarder_sandbox",
    );
    expect(afterFailedUnbind?.bindingState).toBe("bound_offline");
    expect(afterFailedUnbind?.accountId).toBe(`sandbox-${driver.actorId}`);

    // Retry unbind succeeds cleanly without 409.
    const unbound = await controller.unbindAccount(driver, cmd);
    expect(unbound.data.bindingState).toBe("not_bound");
  });

  it("Round 7 Finding 4: setOnline rejects invalid tokenExpiresAt before write and preserves existing reauth_required, while omitted/null preserves and valid ISO renews", async () => {
    const start = new Date("2026-12-13T00:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(start);
    try {
      const { controller } = makeController(new SandboxAdapter());
      const b = { platformCode: "forwarder_sandbox" as const };
      const expiredIso = new Date(start.getTime() - 60 * 60 * 1000).toISOString();
      const futureIso = new Date(start.getTime() + 120 * 60 * 60 * 1000).toISOString();

      const bound = await controller.bindAccount(driver, b);
      const cmd = {
        ...b,
        expectedAccountId: bound.data.accountId,
        expectedBindingEpoch: bound.data.bindingEpoch,
      };
      const initial = await controller.setOnline(driver, {
        ...cmd,
        tokenExpiresAt: expiredIso,
      });
      expect(initial.data).toMatchObject({
        bindingState: "reauth_required",
        reauthRequired: true,
        canReceiveOrders: false,
        tokenExpiresAt: expiredIso,
      });

      // Invalid date string must reject with 400 and leave state untouched.
      await expect(
        controller.setOnline(driver, { ...cmd, tokenExpiresAt: "not-a-date" }),
      ).rejects.toMatchObject({
        status: 400,
        code: "INVALID_TOKEN_EXPIRES_AT",
      });

      // Blank string must also reject rather than silently clearing expiry.
      await expect(
        controller.setOnline(driver, { ...cmd, tokenExpiresAt: "   " }),
      ).rejects.toMatchObject({
        status: 400,
        code: "INVALID_TOKEN_EXPIRES_AT",
      });

      // Rollover calendar date must also reject.
      await expect(
        controller.setOnline(driver, { ...cmd, tokenExpiresAt: "2026-02-30T00:00:00Z" }),
      ).rejects.toMatchObject({
        status: 400,
        code: "INVALID_TOKEN_EXPIRES_AT",
      });

      const afterInvalid = (await controller.getSummary(driver)).data.presences.find(
        (p) => p.platformCode === "forwarder_sandbox",
      );
      expect(afterInvalid).toMatchObject({
        bindingState: "reauth_required",
        reauthRequired: true,
        canReceiveOrders: false,
        tokenExpiresAt: expiredIso,
      });

      // Verify invalid tokenExpiresAt does not even issue a DB UPDATE via PlatformPresenceRepository.
      const dbQueries: string[] = [];
      const db = {
        isEnabled: () => true,
        query: async (sql: string) => {
          dbQueries.push(sql);
          if (sql.includes("FROM ops.phase1_driver_matching_suppressions")) {
            return { rows: [{ held: false }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
      } as unknown as DatabaseService;
      const repoService = new PlatformPresenceService(
        new PlatformPresenceRepository(db),
        undefined,
        undefined,
        new SandboxAdapter(),
      );
      await expect(
        repoService.setOnline("drv-invalid-db", "forwarder_sandbox", "not-a-date"),
      ).rejects.toMatchObject({
        status: 400,
        code: "INVALID_TOKEN_EXPIRES_AT",
      });
      expect(dbQueries.some((q) => q.includes("UPDATE") || q.includes("INSERT"))).toBe(false);

      // Omitted and explicit null preserve existing expiredIso and reauth_required.
      const omitted = await controller.setOnline(driver, cmd);
      expect(omitted.data).toMatchObject({
        bindingState: "reauth_required",
        reauthRequired: true,
        canReceiveOrders: false,
        tokenExpiresAt: expiredIso,
      });
      const explicitNull = await controller.setOnline(driver, {
        ...cmd,
        tokenExpiresAt: null,
      });
      expect(explicitNull.data).toMatchObject({
        bindingState: "reauth_required",
        reauthRequired: true,
        canReceiveOrders: false,
        tokenExpiresAt: expiredIso,
      });

      // Valid future ISO clears reauth_required and restores bound_online.
      const renewed = await controller.setOnline(driver, {
        ...cmd,
        tokenExpiresAt: futureIso,
      });
      expect(renewed.data).toMatchObject({
        bindingState: "bound_online",
        reauthRequired: false,
        canReceiveOrders: true,
        tokenExpiresAt: futureIso,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("Round 7 Finding 1 (SQL boundary): same-account bindAccount retry does not overwrite offline state, and status updates emit atomic column-level SQL without stale token_expires_at", async () => {
    const start = new Date("2026-12-13T00:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(start);
    try {
      const driverId = "driver-r7-f1-sql";
      const futureExpiry = new Date(start.getTime() + 100 * 60 * 60 * 1000).toISOString();
      const expiredExpiry = new Date(start.getTime() - 60 * 60 * 1000).toISOString();
      const epoch = "epoch-r7-1";

      type Row = {
        driver_id: string;
        platform_code: string;
        account_id: string | null;
        online_status: string;
        eligibility: string;
        token_expires_at: Date | null;
        reauth_required: boolean;
        last_online_at: Date | null;
        last_offline_at: Date | null;
        last_heartbeat_at: Date | null;
        updated_at: Date;
        record: Record<string, unknown>;
      };
      const makeRow = (overrides: Partial<Row> = {}): Row => ({
        driver_id: driverId,
        platform_code: "forwarder_sandbox",
        account_id: `sandbox-${driverId}`,
        online_status: "online",
        eligibility: "eligible",
        token_expires_at: new Date(futureExpiry),
        reauth_required: false,
        last_online_at: start,
        last_offline_at: null,
        last_heartbeat_at: start,
        updated_at: start,
        record: {
          driverId,
          platformCode: "forwarder_sandbox",
          accountId: `sandbox-${driverId}`,
          status: "online",
          eligibility: "eligible",
          tokenExpiresAt: futureExpiry,
          reauthRequired: false,
          lastOnlineAt: start.toISOString(),
          lastOfflineAt: null,
          lastHeartbeatAt: start.toISOString(),
          updatedAt: start.toISOString(),
          _bindingEpoch: epoch,
          _rowVersion: 2,
        },
        ...overrides,
      });

      let currentRow: Row = makeRow();
      const updateCalls: Array<{ sql: string; values: readonly unknown[] }> = [];
      let selectCount = 0;

      const db = {
        isEnabled: () => true,
        query: async (sql: string, values: readonly unknown[] = []) => {
          const normalized = sql.replace(/\s+/g, " ").trim();
          if (normalized.startsWith("SELECT") && normalized.includes("FROM ops.phase1_platform_presence")) {
            selectCount += 1;
            return { rows: [currentRow], rowCount: 1 };
          }
          if (normalized.includes("FROM ops.phase1_driver_matching_suppressions")) {
            return { rows: [{ held: false }], rowCount: 1 };
          }
          if (normalized.startsWith("UPDATE ops.phase1_platform_presence")) {
            updateCalls.push({ sql: normalized, values });
            return { rows: [currentRow], rowCount: 1 };
          }
          throw new Error(`Unexpected SQL: ${normalized}`);
        },
      } as unknown as DatabaseService;

      const baseAdapter = new SandboxAdapter();
      let pauseBindAdapter = false;
      let bindArrived!: () => void;
      const bindArrivedPromise = new Promise<void>((r) => { bindArrived = r; });
      let releaseBind!: () => void;
      const releaseBindPromise = new Promise<void>((r) => { releaseBind = r; });

      const pausingAdapter = {
        platformCode: baseAdapter.platformCode,
        bindAccount: async (input: { driverId: string; accountId?: string | null }) => {
          const res = await baseAdapter.bindAccount(input);
          if (pauseBindAdapter) {
            pauseBindAdapter = false;
            bindArrived();
            await releaseBindPromise;
          }
          return res;
        },
        unbindAccount: baseAdapter.unbindAccount.bind(baseAdapter),
      } as unknown as SandboxAdapter;

      const service2 = new PlatformPresenceService(
        new PlatformPresenceRepository(db),
        undefined,
        undefined,
        pausingAdapter,
      );

      // Case A: Instance 2 runs bindAccount retry while instance 1 transitions row to offline.
      pauseBindAdapter = true;
      const retryPromise = service2.bindAccount(driverId, "forwarder_sandbox", null);
      await bindArrivedPromise;
      // Simulate instance 1 completing setOffline in DB while instance 2 was paused.
      currentRow = makeRow({
        online_status: "offline",
        last_offline_at: new Date(start.getTime() + 1000),
        record: {
          ...currentRow.record,
          status: "offline",
          lastOfflineAt: new Date(start.getTime() + 1000).toISOString(),
          _rowVersion: 3,
        },
      });
      releaseBind();
      const retryResult = await retryPromise;

      // Retry must NOT issue an UPDATE that writes stale online / null last_offline_at;
      // it re-reads and returns the latest offline state.
      expect(updateCalls).toHaveLength(0);
      expect(selectCount).toBeGreaterThanOrEqual(2);
      expect(retryResult.status).toBe("offline");
      expect(retryResult.bindingState).toBe("bound_offline");
      expect(retryResult.lastOfflineAt).toBe(new Date(start.getTime() + 1000).toISOString());

      // Case B: Instance 2 holds stale T+100h / reauthRequired=false snapshot while
      // DB already transitioned to expired reauth_required; delayed online(no expiry),
      // offline, and busy must emit atomic SQL that never writes token_expires_at
      // and never overwrites reauth_required with false.
      currentRow = makeRow({
        online_status: "online",
        token_expires_at: new Date(futureExpiry),
        reauth_required: false,
      });
      for (const action of ["online", "offline", "busy"] as const) {
        updateCalls.length = 0;
        const dbDelayed = {
          isEnabled: () => true,
          query: async (sql: string, values: readonly unknown[] = []) => {
            const normalized = sql.replace(/\s+/g, " ").trim();
            if (normalized.startsWith("SELECT") && normalized.includes("FROM ops.phase1_platform_presence")) {
              return { rows: [currentRow], rowCount: 1 };
            }
            if (normalized.includes("FROM ops.phase1_driver_matching_suppressions")) {
              return { rows: [{ held: false }], rowCount: 1 };
            }
            if (normalized.startsWith("UPDATE ops.phase1_platform_presence")) {
              updateCalls.push({ sql: normalized, values });
              // Return DB's newer expired row (simulating instance 1 having updated it earlier).
              return {
                rows: [
                  makeRow({
                    online_status: action === "online" ? "online" : action,
                    token_expires_at: new Date(expiredExpiry),
                    reauth_required: true,
                  }),
                ],
                rowCount: 1,
              };
            }
            throw new Error(`Unexpected SQL: ${normalized}`);
          },
        } as unknown as DatabaseService;
        const sDelayed = new PlatformPresenceService(
          new PlatformPresenceRepository(dbDelayed),
          undefined,
          undefined,
          baseAdapter,
        );
        if (action === "online") {
          await sDelayed.setOnline(driverId, "forwarder_sandbox");
        } else if (action === "offline") {
          await sDelayed.setOffline(driverId, "forwarder_sandbox");
        } else {
          await sDelayed.setBusy(driverId, "forwarder_sandbox");
        }
        expect(updateCalls).toHaveLength(1);
        const { sql, values } = updateCalls[0]!;
        // Atomic column-level UPDATE must not overwrite token_expires_at with stale T+100h
        // and must not pass stale reauth_required=false as a direct overwrite.
        expect(sql).not.toMatch(/\btoken_expires_at\s*=/i);
        expect(sql).toMatch(/reauth_required\s*=\s*\(\s*reauth_required\s+OR\b/i);
        expect(values).not.toContain(false);
        expect(
          values.some((v) => v instanceof Date && v.toISOString() === futureExpiry),
        ).toBe(false);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("Round 9 Finding 1 (SQL boundary): delayed same-account bindAccount retry across unbind rejects 409 and never resurrects the unbound custom account, while fresh rebind and active retry still work", async () => {
    type StoredRow = {
      driver_id: string;
      platform_code: string;
      account_id: string | null;
      online_status: string;
      eligibility: string;
      token_expires_at: Date | null;
      reauth_required: boolean;
      last_online_at: Date | null;
      last_offline_at: Date | null;
      last_heartbeat_at: Date | null;
      updated_at: Date;
      record: Record<string, unknown>;
    };

    const rows = new Map<string, StoredRow>();
    const writeCalls: Array<{ op: "insert" | "update"; sql: string; values: readonly unknown[] }> = [];

    function parseJsonRecord(val: unknown): Record<string, unknown> {
      if (typeof val === "string") {
        return JSON.parse(val) as Record<string, unknown>;
      }
      return (val as Record<string, unknown>) ?? {};
    }

    const db = {
      isEnabled: () => true,
      query: async (sql: string, values: readonly unknown[] = []) => {
        const normalized = sql.replace(/\s+/g, " ").trim();
        if (normalized.startsWith("SELECT") && normalized.includes("FROM ops.phase1_platform_presence")) {
          const driverId = String(values[0]);
          const matched = [...rows.values()].filter((r) => r.driver_id === driverId);
          return { rows: matched, rowCount: matched.length };
        }
        if (normalized.includes("FROM ops.phase1_driver_matching_suppressions")) {
          return { rows: [{ held: false }], rowCount: 1 };
        }
        if (normalized.startsWith("INSERT INTO ops.phase1_platform_presence")) {
          writeCalls.push({ op: "insert", sql: normalized, values });
          const key = `${values[0]}:${values[1]}`;
          const existing = rows.get(key);
          const requiresUnbound = normalized.includes("WHERE ops.phase1_platform_presence.account_id IS NULL");
          if (existing && requiresUnbound && existing.account_id?.trim()) {
            return { rows: [], rowCount: 0 };
          }
          const next: StoredRow = {
            driver_id: String(values[0]),
            platform_code: String(values[1]),
            account_id: (values[2] as string | null) ?? null,
            online_status: String(values[3]),
            eligibility: String(values[4]),
            token_expires_at: (values[5] as Date | null) ?? null,
            reauth_required: Boolean(values[6]),
            last_online_at: (values[7] as Date | null) ?? null,
            last_offline_at: (values[8] as Date | null) ?? null,
            last_heartbeat_at: (values[9] as Date | null) ?? null,
            updated_at: new Date(),
            record: parseJsonRecord(values[10]),
          };
          rows.set(key, next);
          return { rows: [next], rowCount: 1 };
        }
        if (normalized.startsWith("UPDATE ops.phase1_platform_presence")) {
          writeCalls.push({ op: "update", sql: normalized, values });
          const key = `${values[0]}:${values[1]}`;
          const existing = rows.get(key);
          const expectedAccountId = String(values[2]);
          const isUnbind = normalized.includes("account_id = NULL");
          if (!existing || !existing.account_id?.trim() || existing.account_id !== expectedAccountId) {
            return { rows: [], rowCount: 0 };
          }
          if (isUnbind) {
            const existingEpoch = (existing.record._bindingEpoch as string | null | undefined) ?? null;
            const expectedEpoch = (values[8] as string | null) ?? null;
            if (existingEpoch !== expectedEpoch) {
              return { rows: [], rowCount: 0 };
            }
            const next: StoredRow = {
              ...existing,
              account_id: null,
              online_status: String(values[3]),
              eligibility: String(values[4]),
              token_expires_at: null,
              reauth_required: false,
              last_offline_at: (values[5] as Date | null) ?? null,
              last_heartbeat_at: null,
              updated_at: new Date(),
              record: {
                ...existing.record,
                accountId: null,
                status: String(values[3]),
                eligibility: String(values[4]),
                tokenExpiresAt: null,
                reauthRequired: false,
                lastOfflineAt: values[6] ?? null,
                lastHeartbeatAt: null,
                updatedAt: values[7] ?? null,
                _bindingEpoch: null,
                _rowVersion: 0,
              },
            };
            rows.set(key, next);
            return { rows: [next], rowCount: 1 };
          }
          return { rows: [existing], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL: ${normalized}`);
      },
    } as unknown as DatabaseService;

    const baseAdapter = new SandboxAdapter();
    function makePausingBindController() {
      let pause = true;
      let arrived!: () => void;
      const arrivedPromise = new Promise<void>((r) => { arrived = r; });
      let release!: () => void;
      const releasePromise = new Promise<void>((r) => { release = r; });
      const pausingAdapter = {
        platformCode: baseAdapter.platformCode,
        bindAccount: async (input: { driverId: string; accountId?: string | null }) => {
          const res = await baseAdapter.bindAccount(input);
          if (pause) {
            pause = false;
            arrived();
            await releasePromise;
          }
          return res;
        },
        unbindAccount: baseAdapter.unbindAccount.bind(baseAdapter),
      } as unknown as SandboxAdapter;
      const service = new PlatformPresenceService(
        new PlatformPresenceRepository(db),
        undefined,
        undefined,
        pausingAdapter,
      );
      return {
        controller: new PlatformPresenceController(service),
        arrivedPromise,
        release,
      };
    }

    const controller1 = new PlatformPresenceController(
      new PlatformPresenceService(
        new PlatformPresenceRepository(db),
        undefined,
        undefined,
        baseAdapter,
      ),
    );
    const raceDriver: BootstrapRequestIdentity = {
      ...driver,
      actorId: "driver-r9-f1-sql",
    };

    // 1) Bind custom account, then start omitted-accountId bind retry on instance 2 and pause after adapter confirms.
    const initialBound = await controller1.bindAccount(raceDriver, {
      platformCode: "forwarder_sandbox",
      accountId: "custom-sandbox-binding",
    });
    expect(initialBound.data.accountId).toBe("custom-sandbox-binding");

    const pauseOmitted = makePausingBindController();
    const delayedOmitted = pauseOmitted.controller.bindAccount(raceDriver, {
      platformCode: "forwarder_sandbox",
    });
    await pauseOmitted.arrivedPromise;

    // Instance 1 unbinds before instance 2 finishes.
    await controller1.unbindAccount(raceDriver, {
      platformCode: "forwarder_sandbox",
      expectedAccountId: initialBound.data.accountId,
      expectedBindingEpoch: initialBound.data.bindingEpoch,
      reason: "併發解綁測試 1",
    });
    const writesAtUnbind = writeCalls.length;

    pauseOmitted.release();
    await expect(delayedOmitted).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_ACCOUNT_NOT_BOUND",
    });

    // Zero writes emitted after unbind; account stays unbound.
    expect(writeCalls).toHaveLength(writesAtUnbind);
    let summary = await controller1.getSummary(raceDriver);
    expect(summary.data.presences).toEqual([]);
    expect(summary.data.bindablePlatforms).toContainEqual(
      expect.objectContaining({
        platformCode: "forwarder_sandbox",
        accountId: null,
        bindingState: "not_bound",
      }),
    );

    // 2) Same race with explicit accountId="custom-sandbox-binding": bind -> pause -> unbind -> release -> 409 and stays unbound.
    const secondBound = await controller1.bindAccount(raceDriver, {
      platformCode: "forwarder_sandbox",
      accountId: "custom-sandbox-binding",
    });
    const pauseExplicit = makePausingBindController();
    const delayedExplicit = pauseExplicit.controller.bindAccount(raceDriver, {
      platformCode: "forwarder_sandbox",
      accountId: "custom-sandbox-binding",
    });
    await pauseExplicit.arrivedPromise;
    await controller1.unbindAccount(raceDriver, {
      platformCode: "forwarder_sandbox",
      expectedAccountId: secondBound.data.accountId,
      expectedBindingEpoch: secondBound.data.bindingEpoch,
      reason: "併發解綁測試 2",
    });
    const writesAtExplicitUnbind = writeCalls.length;
    pauseExplicit.release();
    await expect(delayedExplicit).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_ACCOUNT_NOT_BOUND",
    });
    expect(writeCalls).toHaveLength(writesAtExplicitUnbind);
    summary = await controller1.getSummary(raceDriver);
    expect(summary.data.presences).toEqual([]);

    // 3) Genuine fresh re-bind after unbind (omitted accountId) assigns sandbox-<driverId>, NOT old custom-sandbox-binding.
    const rebound = await controller1.bindAccount(raceDriver, {
      platformCode: "forwarder_sandbox",
    });
    expect(rebound.data).toMatchObject({
      accountId: "sandbox-driver-r9-f1-sql",
      bindingState: "bound_offline",
    });

    // 4) Genuine idempotent same-account retry while still bound succeeds with 0 writes.
    const writesBeforeIdempotent = writeCalls.length;
    const idempotent = await controller1.bindAccount(raceDriver, {
      platformCode: "forwarder_sandbox",
    });
    expect(idempotent.data).toMatchObject({
      accountId: "sandbox-driver-r9-f1-sql",
      bindingState: "bound_offline",
    });
    expect(writeCalls).toHaveLength(writesBeforeIdempotent);
  });
});

describe("Round 10 Finding 1: driver-level suppression and ownedDispatchBlock independent of 7 binding states", () => {
  it("exposes driverSuppression and ownedDispatchBlock across never-bound hold, bind->hold->unbind->lift, leave, and stale vs fresh heartbeat with sandbox isolation", async () => {
    let incidentHeld = true;
    let onLeave = false;
    const repo = {
      isEnabled: () => false,
      hasActiveIncidentHold: async () => incidentHeld,
    };
    const leaveService = {
      isDriverOnLeave: async () => onLeave,
      assertDriverCanGoOnline: async () => {},
    } as unknown as DriverLeaveService;
    const service = new PlatformPresenceService(
      repo as never,
      undefined,
      leaveService,
      new SandboxAdapter(),
    );
    const controller = new PlatformPresenceController(service);
    const heldDriver: BootstrapRequestIdentity = {
      authMode: "bootstrap_headers",
      actorType: "driver_user",
      actorId: "driver-r10-f1-001",
      realm: "driver",
      tenantId: null,
      roleFamilies: [],
      roles: [],
      scopes: ["driver:read", "driver:write"],
    };

    // 1) Never-bound driver under active incident hold: presences stays [], bindable stays not_bound, driverSuppression.incidentHeld === true
    const neverBoundHeld = await controller.getSummary(heldDriver);
    expect(neverBoundHeld.data.presences).toEqual([]);
    expect(neverBoundHeld.data.bindablePlatforms?.[0]).toMatchObject({
      platformCode: "forwarder_sandbox",
      accountId: null,
      bindingState: "not_bound",
      canReceiveOrders: false,
    });
    expect(neverBoundHeld.data.driverSuppression).toEqual({
      incidentHeld: true,
      onLeave: false,
    });
    expect(neverBoundHeld.data.ownedDispatchBlock).toBeNull();

    // 2) Bind while incident hold is active -> bindingState is incident_hold and driverSuppression.incidentHeld is true;
    //    driver setOnline while held is rejected 409 PLATFORM_INCIDENT_HOLD, while pre-hold online transitions to incident_hold with go_offline available.
    const boundWhileHeld = await controller.bindAccount(heldDriver, {
      platformCode: "forwarder_sandbox",
    });
    expect(boundWhileHeld.data).toMatchObject({
      bindingState: "incident_hold",
      canReceiveOrders: false,
    });
    await expect(
      controller.setOnline(heldDriver, {
        platformCode: "forwarder_sandbox",
        expectedAccountId: boundWhileHeld.data.accountId,
        expectedBindingEpoch: boundWhileHeld.data.bindingEpoch,
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_INCIDENT_HOLD",
    });

    // 3) Unbind while incident hold remains active -> catalog stays not_bound (not turned into bound/incident_hold), driverSuppression stays incidentHeld: true
    await controller.unbindAccount(heldDriver, {
      platformCode: "forwarder_sandbox",
      expectedAccountId: boundWhileHeld.data.accountId,
      expectedBindingEpoch: boundWhileHeld.data.bindingEpoch,
      reason: "事故期間解除綁定",
    });
    const unboundWhileHeld = await controller.getSummary(heldDriver);
    expect(unboundWhileHeld.data.presences).toEqual([]);
    expect(unboundWhileHeld.data.bindablePlatforms?.[0]).toMatchObject({
      platformCode: "forwarder_sandbox",
      accountId: null,
      bindingState: "not_bound",
      canReceiveOrders: false,
    });
    expect(unboundWhileHeld.data.driverSuppression).toEqual({
      incidentHeld: true,
      onLeave: false,
    });
    expect(unboundWhileHeld.data.ownedDispatchBlock).toBeNull();

    // 4) Lift incident hold -> driverSuppression clears
    incidentHeld = false;
    const liftedSummary = await controller.getSummary(heldDriver);
    expect(liftedSummary.data.driverSuppression).toEqual({
      incidentHeld: false,
      onLeave: false,
    });
    expect(liftedSummary.data.ownedDispatchBlock).toBeNull();

    // 5) Unbound driver on leave -> bindable stays not_bound, driverSuppression.onLeave === true
    onLeave = true;
    const leaveUnboundSummary = await controller.getSummary(heldDriver);
    expect(leaveUnboundSummary.data.bindablePlatforms?.[0]).toMatchObject({
      platformCode: "forwarder_sandbox",
      bindingState: "not_bound",
    });
    expect(leaveUnboundSummary.data.driverSuppression).toEqual({
      incidentHeld: false,
      onLeave: true,
    });
    onLeave = false;

    // 6) Bound uber online with lastHeartbeatAt 6 minutes ago -> ownedDispatchBlock reports heartbeat_expired;
    //    recordHeartbeat clears ownedDispatchBlock to null.
    const uberDriverId = "driver-r10-f1-uber";
    const uberDriver: BootstrapRequestIdentity = {
      ...heldDriver,
      actorId: uberDriverId,
    };
    await service.setOnline(uberDriverId, "uber");
    const uberRecord = (await service.listForDriver(uberDriverId)).find(
      (entry) => entry.platformCode === "uber",
    )!;
    uberRecord.accountId = "uber-acct-001";
    uberRecord.lastHeartbeatAt = new Date(
      Date.now() - 6 * 60 * 1000,
    ).toISOString();

    expect(
      await service.findDispatchBlockingPresence(uberDriverId),
    ).toEqual({ platformCode: "uber", reason: "heartbeat_expired" });
    const staleUberSummary = await controller.getSummary(uberDriver);
    expect(staleUberSummary.data.ownedDispatchBlock).toEqual({
      platformCode: "uber",
      reason: "heartbeat_expired",
    });

    await service.recordHeartbeat(uberDriverId, "uber");
    expect(await service.findDispatchBlockingPresence(uberDriverId)).toBeNull();
    const freshUberSummary = await controller.getSummary(uberDriver);
    expect(freshUberSummary.data.ownedDispatchBlock).toBeNull();

    // 7) Bound forwarder_sandbox online with stale heartbeat 6 minutes ago -> ownedDispatchBlock remains null (sandbox isolated)
    const sandboxBound = await controller.bindAccount(heldDriver, {
      platformCode: "forwarder_sandbox",
    });
    await controller.setOnline(heldDriver, {
      platformCode: "forwarder_sandbox",
      expectedAccountId: sandboxBound.data.accountId,
      expectedBindingEpoch: sandboxBound.data.bindingEpoch,
    });
    const sandboxRecord = (await service.listForDriver(heldDriver.actorId!)).find(
      (entry) => entry.platformCode === "forwarder_sandbox",
    )!;
    sandboxRecord.lastHeartbeatAt = new Date(
      Date.now() - 6 * 60 * 1000,
    ).toISOString();
    expect(
      await service.findDispatchBlockingPresence(heldDriver.actorId!),
    ).toBeNull();
    const staleSandboxSummary = await controller.getSummary(heldDriver);
    expect(staleSandboxSummary.data.ownedDispatchBlock).toBeNull();
  });
});

describe("Round 10 Finding 3: isolates legacy unbound online rows from driver bindable catalog and ops summary", () => {
  it("returns clean not_bound in driver catalog and hides legacy unbound online rows from ops while preserving busy and real bound reauth", async () => {
    const legacyDriverId = "driver-r10-f3-legacy";
    const service = new PlatformPresenceService(
      undefined,
      undefined,
      undefined,
      new SandboxAdapter(),
    );
    const controller = new PlatformPresenceController(service);
    const legacyDriver: BootstrapRequestIdentity = {
      authMode: "bootstrap_headers",
      actorType: "driver_user",
      actorId: legacyDriverId,
      realm: "driver",
      tenantId: null,
      roleFamilies: [],
      roles: [],
      scopes: ["driver:read", "driver:write"],
    };
    const opsIdentity: BootstrapRequestIdentity = {
      authMode: "bootstrap_headers",
      actorType: "ops_user",
      actorId: "ops-r10-f3",
      realm: "ops",
      tenantId: null,
      roleFamilies: [],
      roles: [],
      scopes: ["driver:read"],
    };

    const memory = (
      service as unknown as {
        memory: Map<string, Map<string, Record<string, unknown>>>;
      }
    ).memory;
    memory.set(
      legacyDriverId,
      new Map([
        [
          "forwarder_sandbox",
          {
            driverId: legacyDriverId,
            platformCode: "forwarder_sandbox",
            accountId: null,
            status: "online",
            eligibility: "eligible",
            tokenExpiresAt: "2020-01-01T00:00:00Z",
            reauthRequired: false,
            lastOnlineAt: "2020-01-01T00:00:00Z",
            lastOfflineAt: null,
            lastHeartbeatAt: "2020-01-01T00:00:00Z",
            updatedAt: "2020-01-01T00:00:00Z",
          },
        ],
        [
          "uber",
          {
            driverId: legacyDriverId,
            platformCode: "uber",
            accountId: null,
            status: "online",
            eligibility: "eligible",
            tokenExpiresAt: "2020-01-01T00:00:00Z",
            reauthRequired: false,
            lastOnlineAt: "2020-01-01T00:00:00Z",
            lastOfflineAt: null,
            lastHeartbeatAt: "2020-01-01T00:00:00Z",
            updatedAt: "2020-01-01T00:00:00Z",
          },
        ],
      ]),
    );

    // 1) Driver GET: presences excludes legacy unbound online rows; bindablePlatforms[0] is clean not_bound (no stale tokenExpiresAt, reauthRequired: false).
    const driverView = await controller.getSummary(legacyDriver);
    expect(driverView.data.presences).toEqual([]);
    expect(driverView.data.bindablePlatforms).toHaveLength(1);
    expect(driverView.data.bindablePlatforms?.[0]).toMatchObject({
      platformCode: "forwarder_sandbox",
      accountId: null,
      status: "offline",
      eligibility: "pending",
      tokenExpiresAt: null,
      reauthRequired: false,
      bindingState: "not_bound",
      canReceiveOrders: false,
    });

    // 2) Ops GET: excludes legacy unbound online rows on both forwarder_sandbox and uber.
    const opsView = await controller.getSummary(opsIdentity, legacyDriverId);
    expect(opsView.data.presences).toEqual([]);

    // 3) Preserves unbound busy report for both driver and ops.
    memory.get(legacyDriverId)!.set("grab", {
      driverId: legacyDriverId,
      platformCode: "grab",
      accountId: null,
      status: "busy",
      eligibility: "eligible",
      tokenExpiresAt: null,
      reauthRequired: false,
      lastOnlineAt: "2026-12-13T08:00:00Z",
      lastOfflineAt: null,
      lastHeartbeatAt: "2026-12-13T08:00:00Z",
      updatedAt: "2026-12-13T08:00:00Z",
    });
    const driverWithBusy = await controller.getSummary(legacyDriver);
    expect(driverWithBusy.data.presences).toHaveLength(1);
    expect(driverWithBusy.data.presences[0]).toMatchObject({
      platformCode: "grab",
      status: "busy",
    });
    const opsWithBusy = await controller.getSummary(opsIdentity, legacyDriverId);
    expect(opsWithBusy.data.presences).toHaveLength(1);
    expect(opsWithBusy.data.presences[0]).toMatchObject({
      platformCode: "grab",
      status: "busy",
    });

    // 4) First bind on top of legacy unbound online row yields clean bound_offline, and real bound reauth_required still surfaces.
    const bound = await controller.bindAccount(legacyDriver, {
      platformCode: "forwarder_sandbox",
    });
    expect(bound.data).toMatchObject({
      status: "offline",
      bindingState: "bound_offline",
      tokenExpiresAt: null,
      reauthRequired: false,
      lastHeartbeatAt: null,
      canReceiveOrders: false,
    });

    await controller.setOnline(legacyDriver, {
      platformCode: "forwarder_sandbox",
      expectedAccountId: bound.data.accountId,
      expectedBindingEpoch: bound.data.bindingEpoch,
      tokenExpiresAt: "2020-01-01T00:00:00Z",
    });
    const driverWithRealReauth = await controller.getSummary(legacyDriver);
    expect(driverWithRealReauth.data.bindablePlatforms?.[0]).toMatchObject({
      platformCode: "forwarder_sandbox",
      bindingState: "reauth_required",
      reauthRequired: true,
    });
    const opsWithRealReauth = await controller.getSummary(
      opsIdentity,
      legacyDriverId,
    );
    expect(opsWithRealReauth.data.presences).toContainEqual(
      expect.objectContaining({
        platformCode: "forwarder_sandbox",
        bindingState: "reauth_required",
        reauthRequired: true,
      }),
    );
  });
});

describe("Round 11 Finding 1: binding identity/epoch check, maskedAccountId, and required unbind reason", () => {
  it("rejects stale unbind/online/offline after another entry swaps A -> B or rebinds same account A -> A, preserving the newer binding", async () => {
    const { controller } = makeController(new SandboxAdapter());
    const d: BootstrapRequestIdentity = {
      ...driver,
      actorId: "driver-r11-f1-001",
    };
    const b = { platformCode: "forwarder_sandbox" as const };

    // 1) Bind A and go online -> capture maskedAccountId and bindingEpoch E1
    const boundA = await controller.bindAccount(d, {
      ...b,
      accountId: "sandbox-A1234",
    });
    expect(boundA.data.maskedAccountId).toBe("sa••••1234");
    expect(typeof boundA.data.bindingEpoch).toBe("string");
    const onlineA = await controller.setOnline(d, {
      ...b,
      expectedAccountId: boundA.data.accountId,
      expectedBindingEpoch: boundA.data.bindingEpoch,
    });
    expect(onlineA.data).toMatchObject({
      bindingState: "bound_online",
      maskedAccountId: "sa••••1234",
      bindingEpoch: boundA.data.bindingEpoch,
    });

    // 2) Another entry unbinds A (with full confirmation + reason) and binds B -> B is bound_offline with epoch E2
    await controller.unbindAccount(d, {
      ...b,
      expectedAccountId: boundA.data.accountId,
      expectedBindingEpoch: boundA.data.bindingEpoch,
      reason: "換綁帳號 B",
    });
    const boundB = await controller.bindAccount(d, {
      ...b,
      accountId: "sandbox-B5678",
    });
    expect(boundB.data.bindingState).toBe("bound_offline");
    expect(boundB.data.maskedAccountId).toBe("sa••••5678");
    expect(boundB.data.bindingEpoch).not.toBe(boundA.data.bindingEpoch);

    // 3) Stale unbind targeting A (accountId + E1) is rejected 409 PLATFORM_BINDING_CHANGED and leaves B untouched
    await expect(
      controller.unbindAccount(d, {
        ...b,
        expectedAccountId: "sandbox-A1234",
        expectedBindingEpoch: boundA.data.bindingEpoch,
        reason: "不再使用",
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_BINDING_CHANGED",
    });

    // Stale setOffline targeting A is also rejected 409 PLATFORM_BINDING_CHANGED
    await expect(
      controller.setOffline(d, {
        ...b,
        expectedAccountId: "sandbox-A1234",
        expectedBindingEpoch: boundA.data.bindingEpoch,
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_BINDING_CHANGED",
    });

    const summaryAfterStale = await controller.getSummary(d);
    expect(summaryAfterStale.data.presences[0]).toMatchObject({
      accountId: "sandbox-B5678",
      maskedAccountId: "sa••••5678",
      bindingState: "bound_offline",
      bindingEpoch: boundB.data.bindingEpoch,
    });

    // 4) Unbind B with blank/whitespace reason -> 400 PLATFORM_UNBIND_REASON_REQUIRED; valid reason succeeds
    await expect(
      controller.unbindAccount(d, {
        ...b,
        expectedAccountId: "sandbox-B5678",
        expectedBindingEpoch: boundB.data.bindingEpoch,
        reason: "   ",
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: "PLATFORM_UNBIND_REASON_REQUIRED",
    });

    const unboundB = await controller.unbindAccount(d, {
      ...b,
      expectedAccountId: "sandbox-B5678",
      expectedBindingEpoch: boundB.data.bindingEpoch,
      reason: "切換回主帳號",
    });
    expect(unboundB.data).toMatchObject({
      accountId: null,
      maskedAccountId: null,
      bindingEpoch: null,
      bindingState: "not_bound",
    });

    // 5) Same-account rebind (A -> unbind -> A): old E1 fails 409 PLATFORM_BINDING_CHANGED, fresh E3 succeeds
    const rebindA = await controller.bindAccount(d, {
      ...b,
      accountId: "sandbox-A1234",
    });
    expect(rebindA.data.bindingEpoch).not.toBe(boundA.data.bindingEpoch);

    await expect(
      controller.unbindAccount(d, {
        ...b,
        expectedAccountId: "sandbox-A1234",
        expectedBindingEpoch: boundA.data.bindingEpoch,
        reason: "過期畫面操作",
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_BINDING_CHANGED",
    });

    await expect(
      controller.setOnline(d, {
        ...b,
        expectedAccountId: "sandbox-A1234",
        expectedBindingEpoch: boundA.data.bindingEpoch,
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_BINDING_CHANGED",
    });

    const summaryStillA = await controller.getSummary(d);
    expect(summaryStillA.data.presences[0]).toMatchObject({
      accountId: "sandbox-A1234",
      bindingEpoch: rebindA.data.bindingEpoch,
      bindingState: "bound_offline",
    });

    const validUnbindA = await controller.unbindAccount(d, {
      ...b,
      expectedAccountId: "sandbox-A1234",
      expectedBindingEpoch: rebindA.data.bindingEpoch,
      reason: "測試結束",
    });
    expect(validUnbindA.data.bindingState).toBe("not_bound");
  });
});

describe("Round 11 Finding 2 & 3: driver online/offline controls, availableActions, adapter & permission enforcement", () => {
  it("computes backend-authoritative availableActions across all states and enforces driver self-service, adapter presence, config, and write scope", async () => {
    // 1) Absent adapter -> GET advertises no bindable platforms, no actions, and mutations reject 400
    const noAdapterController = new PlatformPresenceController(
      new PlatformPresenceService(),
    );
    const noAdapterSummary = await noAdapterController.getSummary(driver);
    expect(noAdapterSummary.data.bindablePlatforms).toEqual([]);
    await expect(
      noAdapterController.bindAccount(driver, {
        platformCode: "forwarder_sandbox",
      }),
    ).rejects.toMatchObject({ status: 400, code: "PLATFORM_BINDING_UNSUPPORTED" });
    await expect(
      noAdapterController.setOnline(driver, {
        platformCode: "forwarder_sandbox",
      }),
    ).rejects.toMatchObject({ status: 400, code: "PLATFORM_BINDING_UNSUPPORTED" });

    // 2) Self-service disabled via platform config -> GET returns driverSelfServiceBinding:false, availableActions:[], bindablePlatforms:[], mutations reject 403
    const disabledService = new PlatformPresenceService(
      undefined,
      undefined,
      undefined,
      new SandboxAdapter(),
      { driverSelfServiceBinding: { forwarder_sandbox: false } },
    );
    await disabledService.bindAccount("driver-r11-disabled", "forwarder_sandbox", "sandbox-D001");
    const disabledController = new PlatformPresenceController(disabledService);
    const disabledDriver: BootstrapRequestIdentity = {
      ...driver,
      actorId: "driver-r11-disabled",
    };
    const disabledSummary = await disabledController.getSummary(disabledDriver);
    expect(disabledSummary.data.bindablePlatforms).toEqual([]);
    expect(disabledSummary.data.presences[0]).toMatchObject({
      driverSelfServiceBinding: false,
      availableActions: [],
    });
    await expect(
      disabledController.setOnline(disabledDriver, {
        platformCode: "forwarder_sandbox",
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: "PLATFORM_SELF_SERVICE_DISABLED",
    });
    await expect(
      disabledController.unbindAccount(disabledDriver, {
        platformCode: "forwarder_sandbox",
        reason: "試圖解除",
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: "PLATFORM_SELF_SERVICE_DISABLED",
    });

    // 3) Read-only driver (without driver:write) & ops caller -> availableActions:[], bindablePlatforms:[], mutations reject 403 DRIVER_WRITE_FORBIDDEN
    let incidentHeld = false;
    let onLeave = false;
    let adapterHealthStatus: "healthy" | "degraded" | "down" = "healthy";
    const repoStub = {
      isEnabled: () => false,
      hasActiveIncidentHold: async () => incidentHeld,
    };
    const forwarderStub = {
      listAdapterHealth: () => [
        {
          platformCode: "forwarder_sandbox" as const,
          status: adapterHealthStatus,
          reason: adapterHealthStatus === "healthy" ? "ok" : "upstream_fault",
          credentialStatus: "valid",
          authStatus: "authenticated",
          webhookStatus: "healthy",
          rateLimitStatus: "ok",
          lastError: null,
          lastCheckedAt: "2026-12-13T10:00:00Z",
          capabilitySummary: {
            mode: "hybrid" as const,
            productionStatus: "sandbox_only" as const,
            supportsInboundWebhook: true,
            supportsOutboundActions: true,
            supportedWebhookEvents: [],
            notes: [],
          },
        },
      ],
    };
    const leaveStub = {
      isDriverOnLeave: async () => onLeave,
      assertDriverCanGoOnline: async () => {},
    } as unknown as DriverLeaveService;

    const fullService = new PlatformPresenceService(
      repoStub as never,
      forwarderStub as never,
      leaveStub,
      new SandboxAdapter(),
    );
    const fullController = new PlatformPresenceController(fullService);
    const dId = "driver-r11-actions";
    const fullDriver: BootstrapRequestIdentity = { ...driver, actorId: dId };
    const readOnlyDriver: BootstrapRequestIdentity = {
      ...driver,
      actorId: dId,
      scopes: ["driver:read"],
    };
    const opsUser: BootstrapRequestIdentity = {
      authMode: "bootstrap_headers",
      actorType: "ops_user",
      actorId: "ops-r11",
      realm: "ops",
      tenantId: null,
      roleFamilies: [],
      roles: [],
      scopes: ["driver:read"],
    };

    const readOnlyUnbound = await fullController.getSummary(readOnlyDriver);
    expect(readOnlyUnbound.data.bindablePlatforms).toEqual([]);
    await expect(
      fullController.bindAccount(readOnlyDriver, {
        platformCode: "forwarder_sandbox",
      }),
    ).rejects.toMatchObject({ status: 403, code: "DRIVER_WRITE_FORBIDDEN" });

    // Authorized driver not_bound -> bind action
    const unboundSummary = await fullController.getSummary(fullDriver);
    expect(unboundSummary.data.bindablePlatforms?.[0]).toMatchObject({
      bindingState: "not_bound",
      driverSelfServiceBinding: true,
      availableActions: [{ action: "bind", enabled: true, riskLevel: "medium" }],
    });

    // Bind -> bound_offline -> go_online (enabled) + unbind (high risk, requiresReason)
    const bound = await fullController.bindAccount(fullDriver, {
      platformCode: "forwarder_sandbox",
      accountId: "sandbox-R1100",
    });
    expect(bound.data.availableActions).toEqual([
      { action: "go_online", enabled: true, riskLevel: "medium" },
      { action: "unbind", enabled: true, requiresReason: true, riskLevel: "high" },
    ]);

    // Read-only driver & ops caller on bound record get availableActions: []
    const readOnlyBound = await fullController.getSummary(readOnlyDriver);
    expect(readOnlyBound.data.presences[0]?.availableActions).toEqual([]);
    const opsBound = await fullController.getSummary(opsUser, dId);
    expect(opsBound.data.presences[0]?.availableActions).toEqual([]);

    // Go online -> bound_online -> go_offline (enabled) + unbind, and sandbox still isolated from owned dispatch
    const online = await fullController.setOnline(fullDriver, {
      platformCode: "forwarder_sandbox",
      expectedAccountId: bound.data.accountId,
      expectedBindingEpoch: bound.data.bindingEpoch,
    });
    expect(online.data).toMatchObject({
      bindingState: "bound_online",
      canReceiveOrders: true,
      availableActions: [
        { action: "go_offline", enabled: true, riskLevel: "medium" },
        { action: "unbind", enabled: true, requiresReason: true, riskLevel: "high" },
      ],
    });
    expect(await fullService.findDispatchBlockingPresence(dId)).toBeNull();

    // Go offline -> bound_offline, keeps accountId
    const offline = await fullController.setOffline(fullDriver, {
      platformCode: "forwarder_sandbox",
      expectedAccountId: online.data.accountId,
      expectedBindingEpoch: online.data.bindingEpoch,
    });
    expect(offline.data).toMatchObject({
      accountId: "sandbox-R1100",
      bindingState: "bound_offline",
      canReceiveOrders: false,
      availableActions: [
        { action: "go_online", enabled: true, riskLevel: "medium" },
        { action: "unbind", enabled: true, requiresReason: true, riskLevel: "high" },
      ],
    });

    // Suppressed / degraded / reauth states while offline -> go_online disabled with explicit reason & rejected on direct POST
    incidentHeld = true;
    const heldSummary = await fullController.getSummary(fullDriver);
    expect(heldSummary.data.presences[0]).toMatchObject({
      bindingState: "incident_hold",
      availableActions: [
        {
          action: "go_online",
          enabled: false,
          disabledReasonCode: "INCIDENT_HOLD",
          riskLevel: "medium",
        },
        { action: "unbind", enabled: true, requiresReason: true, riskLevel: "high" },
      ],
    });
    await expect(
      fullController.setOnline(fullDriver, {
        platformCode: "forwarder_sandbox",
        expectedAccountId: offline.data.accountId,
        expectedBindingEpoch: offline.data.bindingEpoch,
      }),
    ).rejects.toMatchObject({ status: 409, code: "PLATFORM_INCIDENT_HOLD" });
    incidentHeld = false;

    onLeave = true;
    const leaveSummary = await fullController.getSummary(fullDriver);
    expect(leaveSummary.data.presences[0]?.availableActions?.[0]).toMatchObject({
      action: "go_online",
      enabled: false,
      disabledReasonCode: "DRIVER_ON_LEAVE",
    });
    await expect(
      fullController.setOnline(fullDriver, {
        platformCode: "forwarder_sandbox",
        expectedAccountId: offline.data.accountId,
        expectedBindingEpoch: offline.data.bindingEpoch,
      }),
    ).rejects.toMatchObject({ status: 409, code: "PLATFORM_DRIVER_ON_LEAVE" });
    onLeave = false;

    adapterHealthStatus = "down";
    const downSummary = await fullController.getSummary(fullDriver);
    expect(downSummary.data.presences[0]?.availableActions?.[0]).toMatchObject({
      action: "go_online",
      enabled: false,
      disabledReasonCode: "ADAPTER_UNAVAILABLE",
    });
    await expect(
      fullController.setOnline(fullDriver, {
        platformCode: "forwarder_sandbox",
        expectedAccountId: offline.data.accountId,
        expectedBindingEpoch: offline.data.bindingEpoch,
      }),
    ).rejects.toMatchObject({ status: 503, code: "PLATFORM_ADAPTER_UNAVAILABLE" });
    adapterHealthStatus = "healthy";

    // Real platform remains read-only for driver caller
    await fullService.setOnline(dId, "uber");
    const uberStored = (await fullService.listForDriver(dId)).find(
      (p) => p.platformCode === "uber",
    )!;
    uberStored.accountId = "uber-acct-r11";
    const withUber = await fullController.getSummary(fullDriver);
    const uberRec = withUber.data.presences.find((p) => p.platformCode === "uber");
    expect(uberRec).toMatchObject({
      driverSelfServiceBinding: false,
      availableActions: [],
    });
    await expect(
      fullController.setOffline(fullDriver, { platformCode: "uber" }),
    ).rejects.toMatchObject({ status: 400, code: "PLATFORM_BINDING_UNSUPPORTED" });
  });
});

describe("Round 12 Finding 2: strict driver confirmation fields, unbind reason, legacy null epoch vs missing, and system path compatibility", () => {
  it("rejects bare/missing confirmation identifiers and missing unbind reason for drivers while preserving newer bindings and system paths", async () => {
    const { service, controller } = makeController(new SandboxAdapter());
    const d: BootstrapRequestIdentity = {
      ...driver,
      actorId: "driver-r12-f2-strict",
    };
    const sys: BootstrapRequestIdentity = {
      authMode: "bootstrap_headers",
      actorType: "system",
      actorId: "system-worker-01",
      realm: "system",
      tenantId: null,
      roleFamilies: [],
      roles: [],
      scopes: ["driver:write"],
    };
    const b = { platformCode: "forwarder_sandbox" as const };
    const cmd = (r: { accountId: string | null; bindingEpoch?: string | null }) => ({
      ...b,
      expectedAccountId: r.accountId,
      expectedBindingEpoch: r.bindingEpoch,
    });

    // 1) A -> online -> unbind -> B
    const boundA = await controller.bindAccount(d, { ...b, accountId: "sandbox-A1234" });
    await controller.setOnline(d, cmd(boundA.data));
    await controller.unbindAccount(d, { ...cmd(boundA.data), reason: "換帳號" });
    const boundB = await controller.bindAccount(d, { ...b, accountId: "sandbox-B5678" });

    // A -> B omitting both identifiers across unbind (with and without reason), setOnline, setOffline
    await expect(controller.unbindAccount(d, b)).rejects.toMatchObject({
      status: 400,
      code: "PLATFORM_BINDING_CONFIRMATION_REQUIRED",
    });
    await expect(
      controller.unbindAccount(d, { ...b, reason: "舊版請求解綁" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "PLATFORM_BINDING_CONFIRMATION_REQUIRED",
    });
    await expect(controller.setOnline(d, b)).rejects.toMatchObject({
      status: 400,
      code: "PLATFORM_BINDING_CONFIRMATION_REQUIRED",
    });
    await controller.setOnline(d, cmd(boundB.data));
    await expect(controller.setOffline(d, b)).rejects.toMatchObject({
      status: 400,
      code: "PLATFORM_BINDING_CONFIRMATION_REQUIRED",
    });
    expect((await controller.getSummary(d)).data.bindablePlatforms?.[0]).toMatchObject({
      accountId: "sandbox-B5678",
      bindingState: "bound_online",
      bindingEpoch: boundB.data.bindingEpoch,
    });

    // 2) A -> A rebind passing only expectedAccountId (omitting expectedBindingEpoch)
    await controller.unbindAccount(d, { ...cmd(boundB.data), reason: "切回 A" });
    const reboundA = await controller.bindAccount(d, { ...b, accountId: "sandbox-A1234" });
    await expect(
      controller.unbindAccount(d, {
        ...b,
        expectedAccountId: "sandbox-A1234",
        reason: "無 epoch 解綁",
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: "PLATFORM_BINDING_CONFIRMATION_REQUIRED",
    });
    await expect(
      controller.setOnline(d, { ...b, expectedAccountId: "sandbox-A1234" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "PLATFORM_BINDING_CONFIRMATION_REQUIRED",
    });
    await controller.setOnline(d, cmd(reboundA.data));
    await expect(
      controller.setOffline(d, { ...b, expectedAccountId: "sandbox-A1234" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "PLATFORM_BINDING_CONFIRMATION_REQUIRED",
    });

    // 3) Driver unbind with valid account+epoch but missing/null/blank reason -> 400 PLATFORM_UNBIND_REASON_REQUIRED
    await expect(controller.unbindAccount(d, cmd(reboundA.data))).rejects.toMatchObject({
      status: 400,
      code: "PLATFORM_UNBIND_REASON_REQUIRED",
    });
    await expect(
      controller.unbindAccount(d, { ...cmd(reboundA.data), reason: null }),
    ).rejects.toMatchObject({
      status: 400,
      code: "PLATFORM_UNBIND_REASON_REQUIRED",
    });
    expect((await controller.getSummary(d)).data.bindablePlatforms?.[0]).toMatchObject({
      accountId: "sandbox-A1234",
      bindingState: "bound_online",
    });

    // Passing explicit null epoch against a binding with a real UUID epoch -> 409 PLATFORM_BINDING_CHANGED
    await expect(
      controller.setOffline(d, {
        ...b,
        expectedAccountId: "sandbox-A1234",
        expectedBindingEpoch: null,
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_BINDING_CHANGED",
    });

    // 4) Legacy row with bindingEpoch: null: omitted or blank epoch rejects 400, explicit null succeeds
    const legacyId = "driver-r12-legacy-null-epoch";
    const legacyDriver: BootstrapRequestIdentity = { ...driver, actorId: legacyId };
    const serviceMemory = (
      service as unknown as {
        memory: Map<string, Map<string, Record<string, unknown>>>;
      }
    ).memory;
    serviceMemory.set(
      legacyId,
      new Map([
        [
          "forwarder_sandbox",
          {
            driverId: legacyId,
            platformCode: "forwarder_sandbox",
            accountId: "legacy-acct-001",
            status: "offline",
            eligibility: "eligible",
            tokenExpiresAt: null,
            reauthRequired: false,
            lastOnlineAt: null,
            lastOfflineAt: null,
            lastHeartbeatAt: null,
            updatedAt: "2026-12-13T08:00:00Z",
          },
        ],
      ]),
    );

    await expect(
      controller.setOnline(legacyDriver, {
        ...b,
        expectedAccountId: "legacy-acct-001",
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: "PLATFORM_BINDING_CONFIRMATION_REQUIRED",
    });
    await expect(
      controller.setOnline(legacyDriver, {
        ...b,
        expectedAccountId: "legacy-acct-001",
        expectedBindingEpoch: "   ",
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: "PLATFORM_BINDING_CONFIRMATION_REQUIRED",
    });
    const legacyOnline = await controller.setOnline(legacyDriver, {
      ...b,
      expectedAccountId: "legacy-acct-001",
      expectedBindingEpoch: null,
    });
    expect(legacyOnline.data.bindingState).toBe("bound_online");
    const legacyUnbound = await controller.unbindAccount(legacyDriver, {
      ...b,
      expectedAccountId: "legacy-acct-001",
      expectedBindingEpoch: null,
      reason: "清除舊版帳號",
    });
    expect(legacyUnbound.data.bindingState).toBe("not_bound");

    // 5) System/internal caller without driver self-service restriction retains bare command compatibility
    await controller.setOffline(sys, b, d.actorId!);
    const afterSysOffline = (await controller.getSummary(d)).data.bindablePlatforms?.[0];
    expect(afterSysOffline?.bindingState).toBe("bound_offline");
    await controller.setOnline(sys, b, d.actorId!);
    expect((await controller.getSummary(d)).data.bindablePlatforms?.[0]?.bindingState).toBe(
      "bound_online",
    );
    await controller.unbindAccount(sys, b, d.actorId!);
    expect((await controller.getSummary(d)).data.bindablePlatforms?.[0]?.bindingState).toBe(
      "not_bound",
    );
  });
});

describe("Round 12 Finding 3: busy protection on driver online/offline (service + SQL atomic guard)", () => {
  it("rejects driver setOnline and setOffline with 409 PLATFORM_DRIVER_BUSY while preserving busy, keeps sandbox dispatch isolated, and allows internal transitions", async () => {
    const { service, controller } = makeController(new SandboxAdapter());
    const d: BootstrapRequestIdentity = {
      ...driver,
      actorId: "driver-r12-f3-busy",
    };
    const b = { platformCode: "forwarder_sandbox" as const };

    const bound = await controller.bindAccount(d, { ...b, accountId: "sandbox-busy-01" });
    const cmd = {
      ...b,
      expectedAccountId: bound.data.accountId,
      expectedBindingEpoch: bound.data.bindingEpoch,
    };
    await controller.setBusy(d, b);

    await expect(controller.setOnline(d, cmd)).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_DRIVER_BUSY",
    });
    await expect(controller.setOffline(d, cmd)).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_DRIVER_BUSY",
    });
    await expect(
      controller.unbindAccount(d, { ...cmd, reason: "try unbind while busy" }),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_DRIVER_BUSY",
    });

    const summary = await controller.getSummary(d);
    expect(summary.data.presences[0]).toMatchObject({
      accountId: bound.data.accountId,
      status: "busy",
      canReceiveOrders: false,
      availableActions: [
        {
          action: "go_offline",
          enabled: false,
          disabledReasonCode: "DRIVER_BUSY",
          riskLevel: "medium",
        },
        {
          action: "unbind",
          enabled: false,
          disabledReasonCode: "DRIVER_BUSY",
          requiresReason: true,
          riskLevel: "high",
        },
      ],
    });
    expect(await service.findDispatchBlockingPresence(d.actorId!)).toBeNull();

    // Stale binding epoch conflict still returns 409 PLATFORM_BINDING_CHANGED even if busy
    await expect(
      controller.unbindAccount(d, {
        ...b,
        expectedAccountId: bound.data.accountId,
        expectedBindingEpoch: "stale-epoch",
        reason: "stale epoch",
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_BINDING_CHANGED",
    });

    // System/internal path can legally clear busy via setOnline or unbindAccount
    const cleared = await service.setOnline(d.actorId!, "forwarder_sandbox");
    expect(cleared.status).toBe("online");
    expect(cleared.canReceiveOrders).toBe(true);

    // Non-busy driver unbind succeeds, and system unbind while busy also succeeds
    await controller.setBusy(d, b);
    const sysUnbound = await controller.unbindAccount(
      {
        authMode: "bootstrap_headers",
        actorType: "system",
        actorId: "system-dispatch",
        realm: "system",
        tenantId: null,
        roleFamilies: [],
        roles: [],
        scopes: ["driver:read", "driver:write"],
      },
      { ...b, reason: "system clear after trip" },
      d.actorId!,
    );
    expect(sysUnbound.data.accountId).toBeNull();
    expect(sysUnbound.data.bindingState).toBe("not_bound");

    const rebound = await controller.bindAccount(d, { ...b, accountId: "sandbox-busy-02" });
    const driverUnbound = await controller.unbindAccount(d, {
      ...b,
      expectedAccountId: rebound.data.accountId,
      expectedBindingEpoch: rebound.data.bindingEpoch,
      reason: "normal unbind when not busy",
    });
    expect(driverUnbound.data.accountId).toBeNull();
    expect(driverUnbound.data.bindingState).toBe("not_bound");
  });

  it("enforces SQL-level online_status <> 'busy' guard when cross-instance driver setOnline/setOffline UPDATE lands after setBusy on the same epoch", async () => {
    type StoredRow = {
      driver_id: string;
      platform_code: string;
      account_id: string | null;
      online_status: string;
      eligibility: string;
      token_expires_at: Date | null;
      reauth_required: boolean;
      last_online_at: Date | null;
      last_offline_at: Date | null;
      last_heartbeat_at: Date | null;
      updated_at: Date;
      record: Record<string, unknown>;
    };
    const rows = new Map<string, StoredRow>();
    const observedUpdateSqls: string[] = [];

    function executeSql(sql: string, values: readonly unknown[] = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("SELECT") && normalized.includes("FROM ops.phase1_platform_presence")) {
        const driverId = String(values[0]);
        const matched = [...rows.values()].filter((r) => r.driver_id === driverId);
        return { rows: matched, rowCount: matched.length };
      }
      if (normalized.startsWith("INSERT INTO ops.phase1_platform_presence")) {
        const key = `${values[0]}:${values[1]}`;
        const parsedRecord =
          typeof values[10] === "string"
            ? (JSON.parse(values[10]) as Record<string, unknown>)
            : (values[10] as Record<string, unknown>);
        const next: StoredRow = {
          driver_id: String(values[0]),
          platform_code: String(values[1]),
          account_id: (values[2] as string | null) ?? null,
          online_status: String(values[3]),
          eligibility: String(values[4]),
          token_expires_at: (values[5] as Date | null) ?? null,
          reauth_required: Boolean(values[6]),
          last_online_at: (values[7] as Date | null) ?? null,
          last_offline_at: (values[8] as Date | null) ?? null,
          last_heartbeat_at: (values[9] as Date | null) ?? null,
          updated_at: new Date(),
          record: parsedRecord,
        };
        rows.set(key, next);
        return { rows: [next], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE ops.phase1_platform_presence")) {
        observedUpdateSqls.push(normalized);
        const key = `${values[0]}:${values[1]}`;
        const existing = rows.get(key);
        const expectedAccountId = String(values[2]);
        const expectedEpoch = values[values.length - 1] as string | null;
        const currentEpoch = (existing?.record?._bindingEpoch as string | null) ?? null;
        if (
          !existing ||
          existing.account_id !== expectedAccountId ||
          currentEpoch !== expectedEpoch
        ) {
          return { rows: [], rowCount: 0 };
        }
        if (normalized.includes("online_status <> 'busy'") && existing.online_status === "busy") {
          return { rows: [], rowCount: 0 };
        }
        if (normalized.includes("account_id = NULL")) {
          const next: StoredRow = {
            ...existing,
            account_id: null,
            online_status: String(values[3]),
            eligibility: String(values[4]),
            token_expires_at: null,
            reauth_required: false,
            last_heartbeat_at: null,
            updated_at: new Date(),
            record: {
              ...existing.record,
              accountId: null,
              status: String(values[3]),
              eligibility: String(values[4]),
              _bindingEpoch: null,
              _rowVersion: 0,
            },
          };
          rows.set(key, next);
          return { rows: [next], rowCount: 1 };
        }
        const nextStatus = normalized.includes("online_status = 'online'")
          ? "online"
          : normalized.includes("online_status = 'offline'")
            ? "offline"
            : "busy";
        const next: StoredRow = {
          ...existing,
          online_status: nextStatus,
          updated_at: new Date(),
          record: {
            ...existing.record,
            status: nextStatus,
            _rowVersion: Number(existing.record._rowVersion ?? 0) + 1,
          },
        };
        rows.set(key, next);
        return { rows: [next], rowCount: 1 };
      }
      if (normalized.includes("FROM ops.phase1_driver_matching_suppressions")) {
        return { rows: [{ held: false }], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL: ${normalized}`);
    }

    let delayNextUpdate = false;
    let updateArrived!: () => void;
    let updateArrivedPromise = new Promise<void>((r) => {
      updateArrived = r;
    });
    let releaseUpdate!: () => void;
    let releaseUpdatePromise = new Promise<void>((r) => {
      releaseUpdate = r;
    });

    const db1 = {
      isEnabled: () => true,
      query: async (sql: string, values?: readonly unknown[]) => executeSql(sql, values),
    } as unknown as DatabaseService;
    const db2 = {
      isEnabled: () => true,
      query: async (sql: string, values?: readonly unknown[]) => {
        if (delayNextUpdate && sql.includes("UPDATE ops.phase1_platform_presence")) {
          delayNextUpdate = false;
          updateArrived();
          await releaseUpdatePromise;
        }
        return executeSql(sql, values);
      },
    } as unknown as DatabaseService;

    const adapter = new SandboxAdapter();
    const s1 = new PlatformPresenceService(
      new PlatformPresenceRepository(db1),
      undefined,
      undefined,
      adapter,
    );
    const s2 = new PlatformPresenceService(
      new PlatformPresenceRepository(db2),
      undefined,
      undefined,
      adapter,
    );
    const c2 = new PlatformPresenceController(s2);
    const raceDriver: BootstrapRequestIdentity = {
      ...driver,
      actorId: "driver-r12-sql-busy",
    };

    const bound = await s1.bindAccount(
      raceDriver.actorId!,
      "forwarder_sandbox",
      "sandbox-sql-busy",
    );
    const cmd = {
      platformCode: "forwarder_sandbox" as const,
      expectedAccountId: bound.accountId,
      expectedBindingEpoch: bound.bindingEpoch,
    };

    // 1) Delayed driver setOnline collides with setBusy -> rejected 409 PLATFORM_DRIVER_BUSY
    delayNextUpdate = true;
    const delayedOnline = c2.setOnline(raceDriver, cmd);
    await updateArrivedPromise;
    await s1.setBusy(raceDriver.actorId!, "forwarder_sandbox");
    releaseUpdate();
    await expect(delayedOnline).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_DRIVER_BUSY",
    });
    expect(observedUpdateSqls[0]).toContain("online_status = 'busy'");
    expect(observedUpdateSqls[1]).toContain("online_status <> 'busy'");
    expect(rows.get(`${raceDriver.actorId!}:forwarder_sandbox`)?.online_status).toBe("busy");

    // 2) Reset to online, then delayed driver setOffline collides with setBusy -> rejected 409 PLATFORM_DRIVER_BUSY
    await s1.setOnline(raceDriver.actorId!, "forwarder_sandbox");
    expect(observedUpdateSqls[2]).not.toContain("online_status <> 'busy'");
    updateArrivedPromise = new Promise<void>((r) => {
      updateArrived = r;
    });
    releaseUpdatePromise = new Promise<void>((r) => {
      releaseUpdate = r;
    });
    delayNextUpdate = true;
    const delayedOffline = c2.setOffline(raceDriver, cmd);
    await updateArrivedPromise;
    await s1.setBusy(raceDriver.actorId!, "forwarder_sandbox");
    releaseUpdate();
    await expect(delayedOffline).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_DRIVER_BUSY",
    });
    expect(observedUpdateSqls[3]).toContain("online_status = 'busy'");
    expect(observedUpdateSqls[4]).toContain("online_status <> 'busy'");
    expect(rows.get(`${raceDriver.actorId!}:forwarder_sandbox`)?.online_status).toBe("busy");

    // 3) Reset to online, then delayed driver unbindAccount collides with setBusy -> rejected 409 PLATFORM_DRIVER_BUSY, account preserved
    await s1.setOnline(raceDriver.actorId!, "forwarder_sandbox");
    updateArrivedPromise = new Promise<void>((r) => {
      updateArrived = r;
    });
    releaseUpdatePromise = new Promise<void>((r) => {
      releaseUpdate = r;
    });
    delayNextUpdate = true;
    const delayedUnbind = c2.unbindAccount(raceDriver, {
      ...cmd,
      reason: "sql race unbind while busy",
    });
    await updateArrivedPromise;
    await s1.setBusy(raceDriver.actorId!, "forwarder_sandbox");
    releaseUpdate();
    await expect(delayedUnbind).rejects.toMatchObject({
      status: 409,
      code: "PLATFORM_DRIVER_BUSY",
    });
    expect(observedUpdateSqls[observedUpdateSqls.length - 1]).toContain(
      "online_status <> 'busy'",
    );
    expect(rows.get(`${raceDriver.actorId!}:forwarder_sandbox`)?.online_status).toBe("busy");
    expect(rows.get(`${raceDriver.actorId!}:forwarder_sandbox`)?.account_id).toBe(
      "sandbox-sql-busy",
    );

    // 4) System/internal unbindAccount still clears busy legally
    const sysCleared = await s1.unbindAccount(raceDriver.actorId!, "forwarder_sandbox", {
      reason: "system end trip unbind",
    });
    expect(sysCleared.accountId).toBeNull();
    expect(sysCleared.bindingState).toBe("not_bound");
  });
});

describe("PlatformPresenceRepository SQL parameter type consistency (PG 42P08 regression)", () => {
  function findParameterTypeConflicts(sql: string): string[] {
    const varcharColumns = [
      "driver_id",
      "platform_code",
      "account_id",
      "online_status",
      "eligibility",
    ];
    const paramTypes = new Map<string, Set<string>>();
    const addType = (param: string, type: string) => {
      let set = paramTypes.get(param);
      if (!set) {
        set = new Set<string>();
        paramTypes.set(param, set);
      }
      set.add(type);
    };

    for (const match of sql.matchAll(/(\$\d+)::([a-zA-Z_][a-zA-Z0-9_]*)/g)) {
      addType(match[1]!, match[2]!.toLowerCase());
    }

    const varcharAssignRegex = new RegExp(
      `\\b(?:${varcharColumns.join("|")})\\s*=\\s*(\\$\\d+)(?!::)`,
      "g",
    );
    for (const match of sql.matchAll(varcharAssignRegex)) {
      addType(match[1]!, "varchar");
    }

    const conflicts: string[] = [];
    for (const [param, types] of paramTypes.entries()) {
      if (types.size > 1) {
        conflicts.push(`${param}: ${[...types].sort().join(" vs ")}`);
      }
    }
    return conflicts;
  }

  it("emits consistent PG parameter types without untyped varchar vs ::text 42P08 conflicts across all conditional mutations", async () => {
    const capturedQueries: Array<{ method: string; sql: string }> = [];
    let currentMethod = "unknown";
    const nowIso = "2026-12-13T14:00:00.000Z";
    const mockDb = {
      isEnabled: () => true,
      query: async (sql: string) => {
        capturedQueries.push({ method: currentMethod, sql });
        return {
          rows: [
            {
              driver_id: "driver-sql-type-check",
              platform_code: "forwarder_sandbox",
              account_id: "sandbox-sql-type-check",
              online_status: "offline",
              eligibility: "eligible",
              token_expires_at: null,
              reauth_required: false,
              last_online_at: null,
              last_offline_at: new Date(nowIso),
              last_heartbeat_at: null,
              updated_at: new Date(nowIso),
              record: {
                _bindingEpoch: "epoch-1",
                _rowVersion: 1,
              },
            },
          ],
          rowCount: 1,
        };
      },
    } as unknown as DatabaseService;

    const repo = new PlatformPresenceRepository(mockDb);
    const baseRecord = {
      driverId: "driver-sql-type-check",
      platformCode: "forwarder_sandbox" as const,
      accountId: "sandbox-sql-type-check",
      status: "offline" as const,
      eligibility: "eligible" as const,
      tokenExpiresAt: null,
      reauthRequired: false,
      lastOnlineAt: null,
      lastOfflineAt: nowIso,
      lastHeartbeatAt: null,
      updatedAt: nowIso,
    };

    currentMethod = "bindIfUnbound";
    await repo.bindIfUnbound(baseRecord);

    currentMethod = "updateStatusWhileBound(online+expiry)";
    await repo.updateStatusWhileBound({
      driverId: baseRecord.driverId,
      platformCode: baseRecord.platformCode,
      expectedAccountId: "sandbox-sql-type-check",
      expectedToken: { bindingEpoch: "epoch-1", rowVersion: 1 },
      status: "online",
      tokenExpiresAt: "2026-12-16T14:00:00.000Z",
      reauthRequired: false,
      reauthCutoff: nowIso,
      nowIso,
    });

    currentMethod = "updateStatusWhileBound(online)";
    await repo.updateStatusWhileBound({
      driverId: baseRecord.driverId,
      platformCode: baseRecord.platformCode,
      expectedAccountId: "sandbox-sql-type-check",
      expectedToken: { bindingEpoch: "epoch-1", rowVersion: 1 },
      status: "online",
      rejectIfBusy: true,
      reauthCutoff: nowIso,
      nowIso,
    });

    currentMethod = "updateStatusWhileBound(offline)";
    await repo.updateStatusWhileBound({
      driverId: baseRecord.driverId,
      platformCode: baseRecord.platformCode,
      expectedAccountId: "sandbox-sql-type-check",
      expectedToken: { bindingEpoch: "epoch-1", rowVersion: 1 },
      status: "offline",
      rejectIfBusy: true,
      reauthCutoff: nowIso,
      nowIso,
    });

    currentMethod = "updateStatusWhileBound(busy)";
    await repo.updateStatusWhileBound({
      driverId: baseRecord.driverId,
      platformCode: baseRecord.platformCode,
      expectedAccountId: "sandbox-sql-type-check",
      expectedToken: { bindingEpoch: "epoch-1", rowVersion: 1 },
      status: "busy",
      reauthCutoff: nowIso,
      nowIso,
    });

    currentMethod = "updateHeartbeatWhileBound";
    await repo.updateHeartbeatWhileBound({
      driverId: baseRecord.driverId,
      platformCode: baseRecord.platformCode,
      expectedAccountId: "sandbox-sql-type-check",
      expectedToken: { bindingEpoch: "epoch-1", rowVersion: 1 },
      heartbeatAt: nowIso,
      reauthRequired: false,
    });

    currentMethod = "unbindBoundAccount";
    await repo.unbindBoundAccount(
      { ...baseRecord, accountId: null },
      "sandbox-sql-type-check",
      { bindingEpoch: "epoch-1", rowVersion: 1 },
    );

    currentMethod = "unbindBoundAccount(rejectIfBusy)";
    await repo.unbindBoundAccount(
      { ...baseRecord, accountId: null },
      "sandbox-sql-type-check",
      { bindingEpoch: "epoch-1", rowVersion: 1 },
      { rejectIfBusy: true },
    );

    expect(capturedQueries).toHaveLength(8);
    const conflictsByMethod = capturedQueries
      .map(({ method, sql }) => ({
        method,
        conflicts: findParameterTypeConflicts(sql),
      }))
      .filter((entry) => entry.conflicts.length > 0);

    expect(conflictsByMethod).toEqual([]);
  });
});
