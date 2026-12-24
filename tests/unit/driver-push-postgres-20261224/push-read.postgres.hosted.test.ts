import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DispatchAssignmentRecord,
  DispatchJobRecord,
  DriverTaskRecord,
  OwnedOrderRecord,
} from "@drts/contracts";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { DatabaseService } from "../../../apps/api/src/common/db";
import { GoogleMetadataTokens } from "../../../apps/api/src/common/google-cloud/google-cloud-object-client";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { DriverProfileRepository } from "../../../apps/api/src/modules/driver-profile/driver-profile.repository";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { DriverPushTargetRepository } from "../../../apps/api/src/modules/driver-profile/driver-push-target.repository";
import {
  DRIVER_PUSH_FCM_ENABLED_ENV,
  DRIVER_PUSH_FCM_PROJECT_ID_ENV,
  FcmDriverPushProvider,
} from "../../../apps/api/src/modules/driver-profile/driver-push.provider";
import { DriverPushService } from "../../../apps/api/src/modules/driver-profile/driver-push.service";
import { DriverSosAckPushDispatcher } from "../../../apps/api/src/modules/driver-sos/driver-sos-ack-push.dispatcher";
import { DriverSosRepository } from "../../../apps/api/src/modules/driver-sos/driver-sos.repository";
import { DriverSosService } from "../../../apps/api/src/modules/driver-sos/driver-sos.service";
import { DriverSosVerificationRepository } from "../../../apps/api/src/modules/driver-sos/driver-sos-verification.repository";
import { IncidentRepository } from "../../../apps/api/src/modules/incident/incident.repository";
import { IncidentService } from "../../../apps/api/src/modules/incident/incident.service";
import { DriverTaskOfferPushDispatcher } from "../../../apps/api/src/modules/owned-mobility/driver-task-offer-push.dispatcher";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";

// The existing mandatory CI unit shards migrate the official schema.
// This guard is deliberately hosted-only: never open PostgreSQL on the VM.
const hosted =
  process.env.GITHUB_ACTIONS === "true" && Boolean(process.env.DATABASE_URL);

function identity(
  actorId: string,
  realm: "driver" | "ops",
): BootstrapRequestIdentity {
  return {
    actorId,
    realm,
    authMode: "bootstrap_headers",
    actorType: realm === "driver" ? "driver_user" : "ops_user",
    tenantId: null,
    roles: [realm === "driver" ? "driver_user" : "ops_dispatcher"],
    roleFamilies: [realm],
    scopes: ["incident:read", "incident:write", "driver:read", "driver:write"],
    requestId: `req-${actorId}`,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Production repositories and push service; only the two HTTP calls are fake. */
function pushStack(database: DatabaseService) {
  const posts: any[] = [];
  const tokenRequested = deferred();
  const state: { tokenGate: Promise<void> | null } = { tokenGate: null };
  const audit = new AuditNotificationService();
  const push = new DriverPushService(
    new FcmDriverPushProvider(
      new GoogleMetadataTokens(async () => {
        tokenRequested.resolve();
        if (state.tokenGate) await state.tokenGate;
        return Response.json(
          {
            access_token: "synthetic-access-token",
            token_type: "Bearer",
            expires_in: 3600,
          },
          { headers: { "metadata-flavor": "Google" } },
        );
      }),
      async (_url, init) => {
        posts.push(JSON.parse(String(init?.body)).message);
        return Response.json({ name: "projects/drts-driver-test/messages/m1" });
      },
    ),
    new DriverProfileService(audit, new DriverProfileRepository(database)),
    audit,
    new DriverPushTargetRepository(database),
  );
  return { audit, push, posts, state, tokenRequested: tokenRequested.promise };
}

/** Waits for every push started so far to finish; returns `status/reason`. */
async function settle(send: { mock: { results: { value: unknown }[] } }) {
  await new Promise((done) => setTimeout(done, 25));
  const results = await Promise.all(send.mock.results.map((r) => r.value));
  return results.map((result) => {
    const { status, reason } = result as { status: string; reason: string };
    return `${status}/${reason}`;
  });
}

async function seedDriver(database: DatabaseService, driverId: string) {
  const now = new Date().toISOString();
  const binding = {
    bindingId: `bind-${driverId}`,
    deviceId: `device-${driverId}`,
    deviceLabel: "phone",
    status: "active",
    issuedAt: now,
    refreshedAt: now,
    revokedAt: null,
  };
  const token = `token-${driverId}`;
  await database.query(
    `INSERT INTO ops.phase1_driver_profiles (driver_id, updated_at, record)
     VALUES ($1, $2, $3::jsonb)`,
    [
      driverId,
      now,
      JSON.stringify({
        driverId,
        name: driverId,
        deviceBindings: [binding],
        updatedAt: now,
      }),
    ],
  );
  await database.query(
    `INSERT INTO iam.driver_device_bindings (
       binding_id, driver_id, device_id, device_label, status,
       issued_at, refreshed_at, created_at, updated_at, record
     ) VALUES ($1, $2, $3, 'phone', 'active', $4, $4, $4, $4, $5::jsonb)`,
    [
      binding.bindingId,
      driverId,
      binding.deviceId,
      now,
      JSON.stringify({ ...binding, driverId }),
    ],
  );
  await database.query(
    `INSERT INTO iam.driver_push_device_targets (
       driver_id, binding_id, device_id, platform, app_id, app_version,
       token, token_sha256
     ) VALUES ($1, $2, $3, 'android', 'driver-app', '1.0.0', $4, $5)`,
    [
      driverId,
      binding.bindingId,
      binding.deviceId,
      token,
      createHash("sha256").update(token).digest("hex"),
    ],
  );
}

async function removeDriver(database: DatabaseService, driverId: string) {
  // Push targets cascade from the binding.
  await database.query(
    "DELETE FROM iam.driver_device_bindings WHERE driver_id = $1",
    [driverId],
  );
  await database.query(
    "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = $1",
    [driverId],
  );
}

describe.skipIf(!hosted)(
  "driver push pre-send reads on the official schema (hosted only)",
  () => {
    let database: DatabaseService;
    let driverId: string;

    beforeEach(async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, "drts-driver-test");
      database = new DatabaseService();
      driverId = `driver-push-pg-${randomUUID()}`;
      await seedDriver(database, driverId);
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      try {
        await removeDriver(database, driverId);
      } finally {
        await database.onModuleDestroy();
      }
    });

    describe("task offer", () => {
      let repository: OwnedMobilityRepository;
      let assignment: DispatchAssignmentRecord;
      let task: DriverTaskRecord;

      beforeEach(async () => {
        repository = new OwnedMobilityRepository(database);
        const now = new Date().toISOString();
        const orderId = randomUUID();
        const dispatchJobId = randomUUID();
        const vehicleId = `vehicle-push-pg-${randomUUID()}`;
        const order = {
          orderId,
          orderNo: `ORD-PUSH-PG-${orderId.slice(0, 8)}`,
          orderSource: "owned_app",
          serviceBucket: "standard_taxi",
          dispatchSemantics: "owned_direct",
          status: "assigned",
          tenantId: null,
          passenger: { name: "PG passenger", phone: "0900000000" },
          pickup: { address: "PG pickup", lat: 25.033, lng: 121.565 },
          dropoff: { address: "PG dropoff", lat: 25.047, lng: 121.517 },
          notes: null,
          fixedPrice: false,
          quotedFare: { amountMinor: 25000, currency: "TWD" },
          proofRequirements: {
            minPhotoCount: 0,
            signoffRequired: false,
            expenseProofRequired: false,
          },
          approvalState: "not_required",
          approvalRequestIds: [],
          complianceFlags: [],
          complianceGates: [],
          createdAt: now,
          updatedAt: now,
        } as unknown as OwnedOrderRecord;
        const job = {
          dispatchJobId,
          orderId,
          mode: "auto",
          status: "assigned",
          createdAt: now,
          updatedAt: now,
        } as unknown as DispatchJobRecord;
        assignment = {
          assignmentId: randomUUID(),
          dispatchJobId,
          orderId,
          taskId: randomUUID(),
          vehicleId,
          driverId,
          assignmentType: "metered",
          status: "assigned",
          acceptanceDeadline: new Date(Date.now() + 120_000).toISOString(),
          acceptedAt: null,
          rejectedAt: null,
          rejectReasonCode: null,
          createdAt: now,
          updatedAt: now,
        };
        task = {
          taskId: assignment.taskId,
          orderId,
          dispatchJobId,
          assignmentId: assignment.assignmentId,
          driverId,
          vehicleId,
          sourcePlatform: null,
          routeProvided: false,
          waypoints: [],
          status: "pending_acceptance",
          acceptedAt: null,
          departedAt: null,
          arrivedPickupAt: null,
          startedAt: null,
          completedAt: null,
          actualDistanceKm: null,
          actualDurationSec: null,
          fare: null,
          proof: null,
        } as DriverTaskRecord;
        await repository.withTransaction(async (tx) => {
          await repository.persistOrderWorkflow(tx, {
            orders: [order],
            dispatchJobs: [job],
            dispatchAssignments: [assignment],
            driverTasks: [task],
          });
          await repository.reserveDispatchResources(tx, {
            orderId,
            assignmentId: assignment.assignmentId,
            driverId,
            vehicleId,
            expiresAt: null,
          });
        });
      });
      afterEach(async () => {
        // One transaction: an active assignment may not lose its reservations.
        await database.withTransaction(async (tx) => {
          await tx.query(
            `UPDATE ops.phase1_dispatch_assignments SET status = 'cancelled'
             WHERE assignment_id = $1`,
            [assignment.assignmentId],
          );
          for (const table of [
            "ops.dispatch_resource_reservations",
            "ops.phase1_driver_tasks",
            "ops.phase1_dispatch_assignments",
            "ops.phase1_dispatch_jobs",
            "ops.phase1_owned_orders",
          ]) {
            await tx.query(`DELETE FROM ${table} WHERE order_id = $1`, [
              assignment.orderId,
            ]);
          }
        });
      });

      it("findDispatchAssignmentForRead returns only committed rows and never waits for a row lock", async () => {
        const read = (assignmentId: string) =>
          repository.findDispatchAssignmentForRead(assignmentId);
        expect(await read(assignment.assignmentId)).toEqual(assignment);
        expect(await read(randomUUID())).toBeNull();

        const writer = await database.connect();
        try {
          await writer.query("BEGIN");
          await writer.query(
            `UPDATE ops.phase1_dispatch_assignments
             SET status = 'cancelled',
                 record = record || '{"status":"cancelled"}'::jsonb
             WHERE assignment_id = $1`,
            [assignment.assignmentId],
          );
          // The writer holds the row lock; a locking read would hang here.
          expect((await read(assignment.assignmentId))?.status).toBe(
            "assigned",
          );
          await writer.query("COMMIT");
        } finally {
          writer.release();
        }
        expect((await read(assignment.assignmentId))?.status).toBe("cancelled");
      }, 15000);

      it("posts a committed offer once, and nothing when it is accepted right before the send", async () => {
        const stack = pushStack(database);
        const send = vi.spyOn(stack.push, "sendTaskOffer");
        const dispatcher = new DriverTaskOfferPushDispatcher(
          stack.push,
          repository,
        );
        dispatcher.dispatchTaskOffered(task, assignment, "req-pg-offer");
        expect(await settle(send)).toEqual(["accepted/null"]);
        expect(stack.posts).toHaveLength(1);
        expect(stack.posts[0]).toMatchObject({
          token: `token-${driverId}`,
          data: {
            event: "driver.task.offered.v1",
            task_id: task.taskId,
            instruction_id: `task_offer:${assignment.assignmentId}`,
          },
        });

        const held = pushStack(database);
        const heldSend = vi.spyOn(held.push, "sendTaskOffer");
        const gate = deferred();
        held.state.tokenGate = gate.promise;
        new DriverTaskOfferPushDispatcher(
          held.push,
          repository,
        ).dispatchTaskOffered(task, assignment);
        await held.tokenRequested;
        await database.query(
          `UPDATE ops.phase1_dispatch_assignments
           SET status = 'accepted',
               record = record || '{"status":"accepted"}'::jsonb
           WHERE assignment_id = $1`,
          [assignment.assignmentId],
        );
        gate.resolve();
        expect(await settle(heldSend)).toEqual([
          "rejected/ineligible_before_send",
        ]);
        expect(held.posts).toHaveLength(0);
      }, 15000);

      it("the database refuses an active assignment whose driver differs from its reservation", async () => {
        await expect(
          database.query(
            `UPDATE ops.phase1_dispatch_assignments
             SET record = jsonb_set(record, '{driverId}', '"another-driver"')
             WHERE assignment_id = $1`,
            [assignment.assignmentId],
          ),
        ).rejects.toMatchObject({ code: "23514" });
        expect(
          (
            await repository.findDispatchAssignmentForRead(
              assignment.assignmentId,
            )
          )?.driverId,
        ).toBe(driverId);
      }, 15000);
    });

    describe("SOS acknowledgment", () => {
      const actor = identity(`ops-push-pg-${randomUUID()}`, "ops");
      const competitor = identity(`ops-push-pg-other-${randomUUID()}`, "ops");
      let created: { sosEventId: string; incidentId: string }[];

      beforeEach(() => {
        created = [];
      });
      afterEach(async () => {
        for (const { sosEventId, incidentId } of created) {
          await database.query(
            "DELETE FROM safety.driver_sos_events WHERE sos_event_id = $1",
            [sosEventId],
          );
          for (const [table, column] of [
            ["ops.phase1_incident_timelines", "incident_id"],
            ["ops.phase1_driver_matching_suppressions", "source_incident_id"],
            ["ops.phase1_incidents", "incident_id"],
          ]) {
            await database.query(`DELETE FROM ${table} WHERE ${column} = $1`, [
              incidentId,
            ]);
          }
        }
      });

      async function replica(
        verification = new DriverSosVerificationRepository(database),
      ) {
        const stack = pushStack(database);
        const incident = new IncidentService(
          stack.audit,
          new IncidentRepository(database),
        );
        const repository = new DriverSosRepository(database);
        const sos = new DriverSosService(
          stack.audit,
          incident,
          repository,
          verification,
          undefined,
          undefined,
          new DriverSosAckPushDispatcher(stack.push, repository),
        );
        await incident.onModuleInit();
        await sos.onModuleInit();
        return {
          ...stack,
          sos,
          send: vi.spyOn(stack.push, "sendSosAcknowledgement"),
        };
      }

      async function submit(sos: DriverSosService) {
        const submitted = await sos.submitSosEvent(
          {
            clientEventId: randomUUID(),
            eventType: "traffic_accident",
            severity: "major",
            description: "PG private description",
            originalTriggeredAt: new Date().toISOString(),
            offlineAtTrigger: false,
          },
          identity(driverId, "driver"),
        );
        const ids = {
          sosEventId: submitted.event.sosEventId,
          incidentId: submitted.receipt.incidentId,
        };
        created.push(ids);
        return ids;
      }

      it("posts once for the committed winner, and nothing for a losing replica or a repeat", async () => {
        const winner = await replica();
        const { sosEventId } = await submit(winner.sos);
        // Caches the event before the acknowledgment, so only the database
        // can tell this replica that it lost.
        const loser = await replica();
        const ack = await winner.sos.acknowledgeDuty(
          sosEventId,
          { note: "PG private note" },
          actor,
          "req-pg-ack",
        );
        expect(await settle(winner.send)).toEqual(["accepted/null"]);
        const lost = await loser.sos.acknowledgeDuty(
          sosEventId,
          {},
          competitor,
        );
        await winner.sos.acknowledgeDuty(sosEventId, {}, actor);
        await settle(winner.send);
        await settle(loser.send);

        expect(lost.wonAcknowledgement).toBe(false);
        expect(loser.send).not.toHaveBeenCalled();
        expect(winner.send).toHaveBeenCalledTimes(1);
        expect(winner.posts).toHaveLength(1);
        expect(winner.posts[0].token).toBe(`token-${driverId}`);
        expect(winner.posts[0].data).toMatchObject({
          event: "driver.sos.acknowledged.v1",
          resource_type: "driver_sos_event",
          resource_id: sosEventId,
          effective_at: ack.dutyAcknowledgement.acknowledgedAt,
        });
        expect(JSON.stringify(winner.posts)).not.toContain(actor.actorId);
        expect(JSON.stringify(winner.posts)).not.toContain("PG private");
      }, 15000);

      it("posts nothing when the COMMIT reply is lost, although the acknowledgment is durable", async () => {
        let loseReply = true;
        const h = await replica(
          new DriverSosVerificationRepository({
            isEnabled: () => true,
            connect: async () => {
              const client = await database.connect();
              const query = client.query.bind(client);
              return new Proxy(client, {
                get(target, key) {
                  if (key === "query")
                    return async (sql: string, values?: unknown[]) => {
                      const result = await query(sql, values);
                      if (sql === "COMMIT" && loseReply) {
                        loseReply = false;
                        throw new Error("injected lost COMMIT reply");
                      }
                      return result;
                    };
                  const value = Reflect.get(target, key);
                  return typeof value === "function"
                    ? value.bind(target)
                    : value;
                },
              });
            },
          } as never),
        );
        const { sosEventId } = await submit(h.sos);
        await expect(
          h.sos.acknowledgeDuty(sosEventId, {}, actor),
        ).rejects.toMatchObject({ dutyCommitOutcome: "unknown" });
        const durable = await new DriverSosRepository(
          database,
        ).reloadEventState(sosEventId);
        expect(durable?.event.dutyAcknowledgement.acknowledgedByActorId).toBe(
          actor.actorId,
        );
        await h.sos.acknowledgeDuty(sosEventId, {}, actor);
        await settle(h.send);
        expect(h.send).not.toHaveBeenCalled();
        expect(h.posts).toHaveLength(0);
      }, 15000);

      it("the pre-send read is not blocked by a lock on the SOS row", async () => {
        const h = await replica();
        const { sosEventId } = await submit(h.sos);
        const gate = deferred();
        h.state.tokenGate = gate.promise;
        await h.sos.acknowledgeDuty(sosEventId, {}, actor);
        await h.tokenRequested;
        const holder = await database.connect();
        try {
          await holder.query("BEGIN");
          await holder.query(
            `SELECT 1 FROM safety.driver_sos_events
             WHERE sos_event_id = $1 FOR UPDATE`,
            [sosEventId],
          );
          gate.resolve();
          expect(await settle(h.send)).toEqual(["accepted/null"]);
          await holder.query("ROLLBACK");
        } finally {
          holder.release();
        }
        expect(h.posts).toHaveLength(1);
      }, 15000);

      it.each([
        ["the event is resolved", "status = 'resolved'"],
        ["the event is closed", "status = 'closed'"],
        [
          "the event is a dismissed false alarm",
          "status = 'false_alarm_dismissed'",
        ],
        [
          "another duty owner is recorded",
          `duty_ack_snapshot = duty_ack_snapshot || '{"acknowledgedByActorId":"ops-else"}'::jsonb`,
        ],
        [
          "another acknowledgment time is recorded",
          `duty_ack_snapshot = duty_ack_snapshot || '{"acknowledgedAt":"2026-01-01T00:00:00.000Z"}'::jsonb`,
        ],
      ])(
        "posts nothing when %s right before the send",
        async (_label, change) => {
          const h = await replica();
          const { sosEventId } = await submit(h.sos);
          const gate = deferred();
          h.state.tokenGate = gate.promise;
          await h.sos.acknowledgeDuty(sosEventId, {}, actor);
          await h.tokenRequested;
          const updated = await database.query(
            `UPDATE safety.driver_sos_events SET ${change}
             WHERE sos_event_id = $1`,
            [sosEventId],
          );
          expect(updated.rowCount).toBe(1);
          gate.resolve();
          expect(await settle(h.send)).toEqual([
            "rejected/ineligible_before_send",
          ]);
          expect(h.posts).toHaveLength(0);
        },
        15000,
      );
    });
  },
);
