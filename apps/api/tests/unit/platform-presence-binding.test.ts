import { PATH_METADATA } from "@nestjs/common/constants";
import { describe, expect, it, vi } from "vitest";

import type { BootstrapRequestIdentity } from "../../src/common/auth";
import type { DriverLeaveService } from "../../src/modules/driver-leave/driver-leave.service";
import { SandboxAdapter } from "../../src/modules/forwarder/sandbox.adapter";
import { PlatformPresenceController } from "../../src/modules/platform-presence/platform-presence.controller";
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
    const { controller } = makeController();
    const summary = await controller.getSummary(driver);
    // Before this change, PlatformPresenceService.summary() only ever
    // returned rows the driver already had presence data for: a brand new
    // driver got `presences: []`, with no way to see or act on the
    // sandbox platform at all.
    expect(summary.data.presences).toContainEqual(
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
    const { controller } = makeController();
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
    await controller.bindAccount(driver, { platformCode });

    const [unbindResult, onlineResult] = await Promise.allSettled([
      controller.unbindAccount(driver, { platformCode }),
      controller.setOnline(driver, { platformCode }),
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
    const record = summary.data.presences.find(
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
    expect(driverView.data.presences).toContainEqual(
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
  });
});
