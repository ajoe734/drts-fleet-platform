import { PATH_METADATA } from "@nestjs/common/constants";
import { describe, expect, it } from "vitest";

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
});
