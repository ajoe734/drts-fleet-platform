import { describe, expect, it, vi } from "vitest";

import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { OwnedMobilityController } from "../../src/modules/owned-mobility/owned-mobility.controller";
import type { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";

function identityWithRealm(
  realm: BootstrapRequestIdentity["realm"],
): BootstrapRequestIdentity {
  return {
    actorId: "actor-1",
    realm,
    scopes: [],
    tenantId: null,
    partnerId: null,
  } as unknown as BootstrapRequestIdentity;
}

describe("OwnedMobilityController orders/:orderId/cancel (ops console dispatch board cancel)", () => {
  it("allows an ops identity and calls the real cancel service", async () => {
    const cancelOwnedOrder = vi.fn().mockResolvedValue({
      orderId: "order-ops-cancel",
      status: "cancelled",
    });
    const controller = new OwnedMobilityController(
      { cancelOwnedOrder } as unknown as OwnedMobilityService,
      {} as never,
    );

    const response = await controller.cancelOrder(
      "order-ops-cancel",
      { reason: "ops override" },
      identityWithRealm("ops"),
      "req-ops-cancel",
    );

    expect(response.data).toEqual({
      orderId: "order-ops-cancel",
      status: "cancelled",
    });
    expect(cancelOwnedOrder).toHaveBeenCalledWith(
      "order-ops-cancel",
      { reason: "ops override" },
      "req-ops-cancel",
    );
  });

  it("allows a platform identity", async () => {
    const cancelOwnedOrder = vi.fn().mockResolvedValue({
      orderId: "order-platform-cancel",
      status: "cancelled",
    });
    const controller = new OwnedMobilityController(
      { cancelOwnedOrder } as unknown as OwnedMobilityService,
      {} as never,
    );

    await controller.cancelOrder(
      "order-platform-cancel",
      {},
      identityWithRealm("platform"),
      "req-platform-cancel",
    );

    expect(cancelOwnedOrder).toHaveBeenCalled();
  });

  it("rejects a tenant identity without calling the service, even though the generic orders/* route policy admits the tenant realm", async () => {
    const cancelOwnedOrder = vi.fn();
    const controller = new OwnedMobilityController(
      { cancelOwnedOrder } as unknown as OwnedMobilityService,
      {} as never,
    );

    let error: any;
    try {
      await controller.cancelOrder(
        "order-tenant-cancel",
        {},
        identityWithRealm("tenant"),
        "req-tenant-cancel",
      );
    } catch (e) {
      error = e;
    }

    expect(error).toBeDefined();
    expect(error.code).toBe("ORDER_CANCEL_REALM_FORBIDDEN");
    expect(cancelOwnedOrder).not.toHaveBeenCalled();
  });

  it("rejects a missing identity without calling the service", async () => {
    const cancelOwnedOrder = vi.fn();
    const controller = new OwnedMobilityController(
      { cancelOwnedOrder } as unknown as OwnedMobilityService,
      {} as never,
    );

    let error: any;
    try {
      await controller.cancelOrder(
        "order-no-identity",
        {},
        null,
        "req-no-identity",
      );
    } catch (e) {
      error = e;
    }

    expect(error).toBeDefined();
    expect(error.code).toBe("ORDER_CANCEL_REALM_FORBIDDEN");
    expect(cancelOwnedOrder).not.toHaveBeenCalled();
  });
});
