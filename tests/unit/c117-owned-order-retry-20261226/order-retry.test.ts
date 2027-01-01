import { randomUUID } from "node:crypto";
import { json } from "node:stream/consumers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveRouteAuthPolicy } from "../../../apps/api/src/common/auth/auth.policy";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { command, isolatedPostgres, operator, type Instance } from "./postgres";

describe("POST /api/orders on independent PostgreSQL pools", () => {
  const { start, rows, lock, waitForLocks } = isolatedPostgres();
  const key = "c117-create";
  const create = (app: Instance, body = command) =>
    app.controller.createOwnedOrder(
      body,
      operator,
      randomUUID(),
      undefined,
      key,
    );

  beforeEach(() => {
    const policy = resolveRouteAuthPolicy("POST", "/api/orders")!;
    expect(policy.allowedRealms).toContain(operator.realm);
    expect(policy.requiredScopes).toContain("owned:write");
    expect(operator.scopes).toEqual(
      expect.arrayContaining(policy.requiredScopes),
    );
  });

  function effects() {
    const events = vi.spyOn(
      OpsDispatchEventsService.prototype,
      "publishOrderCreated",
    );
    const audit = vi.spyOn(
      AuditNotificationService.prototype,
      "recordAuditLogAsync",
    );
    return (ids: string[]) => {
      expect(events.mock.calls.map(([order]) => order.orderId)).toEqual(ids);
      for (const name of [
        "create_owned_standard_taxi_order",
        "order.spatial_audit.snapshot_created",
      ]) {
        expect(
          audit.mock.calls
            .filter(([entry]) => entry.actionName === name)
            .map(([entry]) => entry.resourceId),
        ).toEqual(ids);
      }
    };
  }

  async function snapshot() {
    return {
      orders: await rows(
        "SELECT order_id, order_no, status FROM ops.phase1_owned_orders",
      ),
      traces: await rows(
        "SELECT order_id, event_type FROM ops.phase1_dispatch_trace_logs",
      ),
      receipts: await rows(
        `SELECT actor_id, payload_hash, status, status_code,
        response_body->>'orderId' AS order_id, response_body->>'orderNo' AS order_no
        FROM ops.idempotency_records WHERE scope='orders:passenger_create' AND idempotency_key=$1`,
        [key],
      ),
    };
  }

  async function verifyReplay(
    original: Instance,
    expected?: { orderId: string; orderNo: string },
  ) {
    const cold = await start(true);
    const first = (await create(cold)).data;
    if (expected) expect(first).toMatchObject(expected);
    expect(first.status).toBe("ready_for_dispatch");
    await expect(
      create(cold, { ...command, dropoff: { address: "Changed" } }),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "IDEMPOTENCY_KEY_REUSED" } },
    });
    const reader = await start(true);
    for (const app of [original, cold, reader]) {
      expect((await create(app)).data).toEqual(first);
    }
    const { orderId, orderNo, status } = first;
    const identity = { order_id: orderId, order_no: orderNo };
    expect(await snapshot()).toEqual({
      orders: [{ ...identity, status }],
      traces: [{ order_id: orderId, event_type: "order.ready_for_dispatch" }],
      receipts: [
        {
          ...identity,
          status: "completed",
          status_code: 201,
          actor_id: operator.actorId,
          payload_hash: computePayloadHash(command),
        },
      ],
    });
    const listed = await json(
      (await reader.controller.listOrders()).getStream(),
    );
    expect(listed).toMatchObject({
      data: { items: [{ ...identity, status }] },
    });
    expect((await reader.controller.getOrder(orderId)).data).toMatchObject({
      orderId,
      orderNo,
      status,
    });
    return orderId;
  }

  it("rejects a concurrent same-key writer, then replays the original 201", async () => {
    const check = effects();
    const a = await start(true);
    const b = await start(true);
    const release = await lock(
      "LOCK TABLE ops.phase1_owned_orders IN SHARE MODE",
    );
    const first = create(a);
    try {
      await waitForLocks("INSERT INTO ops.phase1_owned_orders");
      await expect(create(b)).rejects.toMatchObject({
        status: 409,
        response: { error: { code: "IDEMPOTENCY_IN_PROGRESS" } },
      });
    } finally {
      await release();
    }
    check([await verifyReplay(a, (await first).data)]);
  }, 20_000);

  it.each(["insert", "receipt"])(
    "rolls back a lock timeout at %s before retrying",
    async (stage) => {
      const check = effects();
      // The receipt row may still be uncommitted. Gate its real UPDATE after
      // both writes are visible to that transaction, using an independent session.
      if (stage === "receipt") {
        await rows(`CREATE FUNCTION wait_for_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM ops.phase1_owned_orders o
            JOIN ops.phase1_dispatch_trace_logs t USING (order_id)
            WHERE o.order_id=NEW.response_body->>'orderId' AND t.event_type='order.ready_for_dispatch')
          THEN RAISE EXCEPTION 'order and initial trace missing'; END IF;
          PERFORM pg_advisory_xact_lock(11700932);
          RETURN NEW;
        END $$;
        CREATE TRIGGER wait_for_receipt BEFORE UPDATE OF status ON ops.idempotency_records
        FOR EACH ROW WHEN (NEW.scope='orders:passenger_create' AND NEW.status='completed')
        EXECUTE FUNCTION wait_for_receipt()`);
      }
      const a = await start(true);
      for (const writer of stage === "receipt" ? [a, await start(true)] : [a]) {
        const release = await lock(
          stage === "receipt"
            ? "SELECT pg_advisory_xact_lock(11700932)"
            : "LOCK TABLE ops.phase1_owned_orders IN SHARE MODE",
        );
        try {
          const failed = create(writer).catch((error: unknown) => error);
          await waitForLocks(
            stage === "receipt"
              ? "UPDATE ops.idempotency_records"
              : "INSERT INTO ops.phase1_owned_orders",
          );
          if (stage === "receipt") {
            expect(await snapshot()).toEqual({
              orders: [],
              traces: [],
              receipts: [],
            });
            check([]);
          }
          expect(await failed).toMatchObject({ code: "55P03" });
        } finally {
          await release();
        }
        expect(await snapshot()).toEqual({
          orders: [],
          traces: [],
          receipts: [],
        });
        check([]);
      }
      check([await verifyReplay(a)]);
    },
    30_000,
  );

  it("recovers a real COMMIT whose acknowledgement the driver lost", async () => {
    const check = effects();
    const a = await start(true);
    let dropped = false;
    a.pool.once("acquire", (client) => {
      const send = client.query.bind(client);
      client.query = new Proxy(send, {
        apply(target, self, args) {
          const result = Reflect.apply(target, self, args);
          if (args[0] !== "COMMIT" || dropped) return result;
          return Promise.resolve(result).then(() => {
            dropped = true;
            throw new Error("Simulated lost COMMIT acknowledgement");
          });
        },
      });
    });
    const first = await create(a);
    expect(dropped).toBe(true);
    expect((await snapshot()).receipts).toMatchObject([
      { status: "completed", order_id: first.data.orderId },
    ]);
    check([await verifyReplay(a, first.data)]);
  }, 20_000);

  it("replays after the completed controller response is discarded", async () => {
    const check = effects();
    const a = await start(true);
    await create(a);
    const [saved] = (await snapshot()).orders;
    check([
      await verifyReplay(a, {
        orderId: saved!.order_id,
        orderNo: saved!.order_no,
      }),
    ]);
  }, 20_000);
});
