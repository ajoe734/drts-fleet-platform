import "reflect-metadata";
import { createHash, randomUUID } from "node:crypto";
import { Logger, Module, type INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { EventEmitterModule } from "@nestjs/event-emitter";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverProfileModule } from "../../src/modules/driver-profile/driver-profile.module";
import {
  DRIVER_PUSH_FCM_ENABLED_ENV,
  DRIVER_PUSH_FCM_PROJECT_ID_ENV,
} from "../../src/modules/driver-profile/driver-push.provider";
import { DriverPushService } from "../../src/modules/driver-profile/driver-push.service";
import { DriverSosAckPushDispatcher } from "../../src/modules/driver-sos/driver-sos-ack-push.dispatcher";
import { DriverSosModule } from "../../src/modules/driver-sos/driver-sos.module";
import { DriverSosRepository } from "../../src/modules/driver-sos/driver-sos.repository";
import { DriverSosService } from "../../src/modules/driver-sos/driver-sos.service";
import { IncidentService } from "../../src/modules/incident/incident.service";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const DRIVER_ID = "driver-sos-push-001";
const OTHER_DRIVER_ID = "driver-sos-push-002";
const ACTOR_ID = "ops-sos-push-actor";
const OTHER_ACTOR_ID = "ops-sos-push-other";
const NOTE = "Private duty note";
const PRIVATE_TEXT = [
  ACTOR_ID,
  OTHER_ACTOR_ID,
  NOTE,
  "Private SOS description",
  "25.033",
  "121.5654",
  "Private address",
  "PRIVATE-PLATE-1",
];

type Row = Record<string, any>;
type Tables = { incidents: Map<string, Row>; events: Map<string, Row> };

const cloneTables = (tables: Tables): Tables => ({
  incidents: structuredClone(tables.incidents),
  events: structuredClone(tables.events),
});

const EVENT_COLUMNS = [
  "sos_event_id",
  "client_event_id",
  "event_no",
  "incident_id",
  "driver_id",
  "vehicle_id",
  "plate_no",
  "order_id",
  "task_id",
  "status",
  "event_type",
  "severity",
  "description",
  "location_snapshot",
  "original_triggered_at",
  "server_received_at",
  "fleet_report_confirmed_at",
  "offline_at_trigger",
  "false_alarm_snapshot",
  "duty_ack_snapshot",
  "created_at",
  "updated_at",
];
const RANK = [
  "submitted",
  "duty_alerted",
  "acknowledged",
  "investigating",
  "resolved",
  "closed",
];

/**
 * PostgreSQL boundary only: SQL text, transactions and every decision come
 * from the production repositories. It models the conditional updates in
 * sequence; the hosted suite in tests/unit/driver-push-postgres-20261224 runs
 * the same paths on the official schema.
 */
class FakeDatabase {
  committed: Tables = { incidents: new Map(), events: new Map() };
  log: string[] = [];
  eventReads = 0;
  failAckUpdate = false;
  /** "lost": COMMIT applies but its reply is lost. "rejected": not applied. */
  ackCommitFault: "lost" | "rejected" | null = null;
  failIncidentOwnerWrite = false;
  failEventReads: Error | null = null;
  onIncidentRead: (() => void) | null = null;
  onAckCommitted: (() => void) | null = null;

  setIncidentOwner(tables: Tables, incidentId: string, owner: string | null) {
    const row = tables.incidents.get(incidentId)!;
    row.assigned_to = owner;
    row.record = { ...row.record, assignedTo: owner };
  }

  run(tables: Tables, sql: string, values: readonly any[]): Row[] {
    const id = String(values[0]);
    if (sql.includes("INSERT INTO ops.phase1_incidents (")) {
      const record = JSON.parse(String(values[14]));
      tables.incidents.set(id, { assigned_to: values[9] ?? null, record });
      return [{ record }];
    }
    if (sql.includes("WITH current_owner AS MATERIALIZED")) {
      if (this.failIncidentOwnerWrite) throw new Error("owner write failed");
      const row = tables.incidents.get(id)!;
      const previous = row.assigned_to;
      if (previous === null || previous === values[1] || values[3]) {
        this.setIncidentOwner(tables, id, values[1]);
      }
      return [{ record: row.record, previous_owner: previous }];
    }
    if (sql.includes("WITH current_row AS MATERIALIZED")) {
      const held = tables.incidents.get(id)!.assigned_to === values[1];
      if (held) this.setIncidentOwner(tables, id, values[2]);
      return [{ was_still_owner: held }];
    }
    if (sql.includes("UPDATE ops.phase1_incidents")) {
      this.setIncidentOwner(tables, id, values[1]);
      return [];
    }
    if (sql.includes("SELECT assigned_to FROM ops.phase1_incidents")) {
      return [{ assigned_to: tables.incidents.get(id)!.assigned_to }];
    }
    if (sql.includes("FROM ops.phase1_incidents")) {
      const hook = this.onIncidentRead;
      this.onIncidentRead = null;
      const rows = [...tables.incidents.entries()]
        .filter(([key]) => !values.length || key === id)
        .map(([, row]) => ({ record: structuredClone(row.record) }));
      hook?.();
      return rows;
    }
    if (sql.includes("INSERT INTO safety.driver_sos_events")) {
      const row = Object.fromEntries(
        EVENT_COLUMNS.map((column, index) => [column, values[index]]),
      );
      for (const column of [
        "location_snapshot",
        "false_alarm_snapshot",
        "duty_ack_snapshot",
      ]) {
        row[column] = JSON.parse(String(row[column]));
      }
      tables.events.set(id, row);
      return [];
    }
    if (sql.includes("UPDATE safety.driver_sos_events")) {
      if (!sql.includes("duty_ack_snapshot = $3")) return [];
      if (this.failAckUpdate) throw new Error("ack update rejected");
      const row = tables.events.get(id)!;
      if (row.duty_ack_snapshot.acknowledgedByActorId) return [];
      if (RANK.indexOf(row.status) < RANK.indexOf(values[1])) {
        row.status = values[1];
      }
      row.duty_ack_snapshot = JSON.parse(String(values[2]));
      row.updated_at = values[3];
      return [structuredClone(row)];
    }
    if (sql.includes("FROM safety.driver_sos_events")) {
      if (sql.includes("driver_id = $1")) return [];
      if (sql.includes("AS owner")) {
        const row = tables.events.get(id);
        return row
          ? [{ owner: row.duty_ack_snapshot.acknowledgedByActorId }]
          : [];
      }
      if (!sql.includes("FOR UPDATE") && values.length) {
        this.eventReads += 1;
        if (this.failEventReads) throw this.failEventReads;
      }
      return [...tables.events.values()]
        .filter((row) => !values.length || row.sos_event_id === id)
        .map((row) => structuredClone(row));
    }
    if (sql.includes("FROM ops.phase1_driver_profiles")) {
      const now = new Date().toISOString();
      return [DRIVER_ID, OTHER_DRIVER_ID]
        .filter((driverId) => !values.length || driverId === id)
        .map((driverId) => ({
          record: {
            driverId,
            name: driverId,
            deviceBindings: [
              {
                bindingId: `binding-${driverId}`,
                deviceId: `device-${driverId}`,
                deviceLabel: "phone",
                status: "active",
                issuedAt: now,
                refreshedAt: now,
                revokedAt: null,
              },
            ],
            updatedAt: now,
          },
        }));
    }
    if (sql.includes("FROM iam.driver_push_device_targets")) {
      return [
        {
          driver_id: id,
          binding_id: `binding-${id}`,
          device_id: `device-${id}`,
          token: `token-${id}`,
          status: "active",
          platform: "android",
          binding_status: "active",
          binding_revoked_at: null,
        },
      ];
    }
    return [];
  }
}

const fake = vi.hoisted(() => ({ current: null as unknown }));
const db = () => fake.current as FakeDatabase;

vi.mock("pg", () => {
  const result = (rows: unknown[]) => ({ rows, rowCount: rows.length });
  class Pool {
    async query(sql: string, values: readonly unknown[] = []) {
      return result(db().run(db().committed, sql, values));
    }
    async connect() {
      let pending = db().committed;
      let acknowledged = false;
      return {
        query: async (sql: string, values: readonly unknown[] = []) => {
          if (sql === "BEGIN") {
            pending = cloneTables(db().committed);
            acknowledged = false;
            return result([]);
          }
          if (sql === "ROLLBACK") {
            db().log.push("ROLLBACK");
            return result([]);
          }
          if (sql === "COMMIT") {
            const fault = acknowledged ? db().ackCommitFault : null;
            if (acknowledged) db().ackCommitFault = null;
            if (fault === "rejected") throw new Error("commit rejected");
            db().committed = pending;
            if (acknowledged) {
              db().log.push("COMMIT:ack");
              const hook = db().onAckCommitted;
              db().onAckCommitted = null;
              hook?.();
            }
            if (fault === "lost") throw new Error("commit reply lost");
            return result([]);
          }
          const rows = db().run(pending, sql, values);
          if (sql.includes("duty_ack_snapshot = $3") && rows.length) {
            acknowledged = true;
          }
          return result(rows);
        },
        release: () => undefined,
      };
    }
    on() {}
    async end() {}
  }
  return { Pool, default: { Pool } };
});

// AppModule registers the emitter globally; everything else is DriverSosModule.
@Module({ imports: [EventEmitterModule.forRoot(), DriverSosModule] })
class SosTestModule {}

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
const actor = identity(ACTOR_ID, "ops");
const otherActor = identity(OTHER_ACTOR_ID, "ops");

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("DRIVER-PUSH-NOTIFICATION-CODE-20261209-DEV-14 driver.sos.acknowledged push", () => {
  const apps: INestApplicationContext[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  let fcmPosts: Array<{ url: string; body: any }>;
  let fcmResponse: () => Response | Promise<Response>;
  let holdToken: Promise<void> | null;

  /** Boots one API instance; a second call models another replica. */
  async function boot() {
    const app = await NestFactory.createApplicationContext(SosTestModule, {
      logger: false,
      abortOnError: false,
    });
    apps.push(app);
    const push = app.get(DriverPushService);
    return {
      sos: app.get(DriverSosService),
      incidents: app.get(IncidentService),
      repository: app.get(DriverSosRepository),
      dispatcher: app.get(DriverSosAckPushDispatcher),
      audit: app.get(AuditNotificationService),
      push,
      send: vi.spyOn(push, "sendSosAcknowledgement"),
    };
  }
  type Harness = Awaited<ReturnType<typeof boot>>;

  async function submit(h: Harness, driverId = DRIVER_ID) {
    const submitted = await h.sos.submitSosEvent(
      {
        clientEventId: randomUUID(),
        eventType: "traffic_accident",
        severity: "major",
        description: "Private SOS description",
        plateNo: "PRIVATE-PLATE-1",
        location: {
          lat: 25.033,
          lng: 121.5654,
          accuracyM: 5,
          recordedAt: new Date().toISOString(),
          reverseGeocodedAddress: "Private address",
          geocodeProvider: null,
        },
        originalTriggeredAt: new Date().toISOString(),
        offlineAtTrigger: false,
      },
      identity(driverId, "driver"),
    );
    db().log = [];
    db().eventReads = 0;
    return {
      sosEventId: submitted.event.sosEventId,
      incidentId: submitted.receipt.incidentId,
    };
  }

  /** Lets every background send reach its end before a negative assertion. */
  async function settle(h: Harness) {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const settled = await Promise.allSettled(
      h.send.mock.results.map((item) => item.value),
    );
    await new Promise((resolve) => setImmediate(resolve));
    return settled.map((item) =>
      item.status === "fulfilled" ? (item.value as any) : item.reason,
    );
  }

  const storedEvent = (sosEventId: string) =>
    db().committed.events.get(sosEventId)!;

  beforeEach(() => {
    fake.current = new FakeDatabase();
    fcmPosts = [];
    holdToken = null;
    fcmResponse = () =>
      Response.json({ name: "projects/drts-driver-test/messages/msg-sos-1" });
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
    vi.stubEnv("DATABASE_URL", "postgresql://fake.invalid/unit");
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
    vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, "drts-driver-test");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        if (String(input).startsWith("http://metadata.google.internal/")) {
          if (holdToken) await holdToken;
          return Response.json(
            {
              access_token: "synthetic-access-token",
              token_type: "Bearer",
              expires_in: 3600,
            },
            { headers: { "metadata-flavor": "Google" } },
          );
        }
        db().log.push("FCM");
        fcmPosts.push({
          url: String(input),
          body: JSON.parse(String(init?.body)),
        });
        return fcmResponse();
      }),
    );
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
    process.off("unhandledRejection", onUnhandled);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("wires the dispatcher into DriverSosModule and keeps positional construction", () => {
    expect(Reflect.getMetadata("providers", DriverSosModule)).toContain(
      DriverSosAckPushDispatcher,
    );
    expect(Reflect.getMetadata("imports", DriverSosModule)).toContain(
      DriverProfileModule,
    );
    const audit = new AuditNotificationService();
    expect(
      new DriverSosService(audit, new IncidentService(audit)),
    ).toBeInstanceOf(DriverSosService);
  });

  it("sends one push to the SOS driver only after the acknowledgment commits", async () => {
    const h = await boot();
    const { sosEventId } = await submit(h);
    await submit(h, OTHER_DRIVER_ID);

    const result = await h.sos.acknowledgeDuty(
      sosEventId,
      { note: NOTE },
      actor,
      "req-ack-1",
    );
    const [delivery] = await settle(h);

    expect(result.wonAcknowledgement).toBe(true);
    const acknowledgedAt = result.dutyAcknowledgement.acknowledgedAt!;
    expect(db().log).toEqual(["COMMIT:ack", "FCM"]);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send.mock.calls[0]![0]).toMatchObject({
      sosEventId,
      driverId: DRIVER_ID,
      acknowledgedAt,
      requestId: "req-ack-1",
    });
    expect(delivery).toMatchObject({
      status: "accepted",
      event: "driver.sos.acknowledged.v1",
      driverId: DRIVER_ID,
    });

    expect(fcmPosts).toHaveLength(1);
    const { message } = fcmPosts[0]!.body;
    expect(message.token).toBe(`token-${DRIVER_ID}`);
    expect(message.notification).toEqual({
      title: "值班人員已認領 SOS",
      body: "值班人員已認領您的 SOS 通報，請開啟司機 App 查看最新狀態",
    });
    const digest = createHash("sha256")
      .update(
        JSON.stringify([
          sosEventId,
          acknowledgedAt,
          "driver.sos.acknowledged.v1",
        ]),
      )
      .digest("hex");
    // Exact payload: no actor, note, description, location, plate or incident.
    expect(message.data).toEqual({
      event_id: `evt:${digest.slice(0, 32)}`,
      resource_type: "driver_sos_event",
      resource_id: sosEventId,
      instruction_id: `sos_ack:${sosEventId}`,
      event: "driver.sos.acknowledged.v1",
      kind: "sos_acknowledged",
      severity: "critical",
      effective_at: acknowledgedAt,
      expires_at: new Date(Date.parse(acknowledgedAt) + 300_000).toISOString(),
    });
    expect(message.android.priority).toBe("high");
    expect(message.apns.headers["apns-priority"]).toBe("10");
    for (const secret of PRIVATE_TEXT) {
      expect(JSON.stringify(fcmPosts)).not.toContain(secret);
    }
    expect(unhandled).toEqual([]);
  });

  it("keeps the duty actor and the device token out of the push audit", async () => {
    const h = await boot();
    const { sosEventId } = await submit(h);
    const recordAudit = vi.spyOn(h.audit, "recordAuditLog");
    await h.sos.acknowledgeDuty(sosEventId, { note: NOTE }, actor);
    await settle(h);

    const pushAudits = recordAudit.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.actionName === "send_driver_urgent_push");
    expect(pushAudits).toHaveLength(1);
    expect(pushAudits[0]).toMatchObject({
      resourceType: "driver_sos_event",
      resourceId: sosEventId,
    });
    for (const secret of [...PRIVATE_TEXT, `token-${DRIVER_ID}`]) {
      expect(JSON.stringify(pushAudits)).not.toContain(secret);
    }
  });

  it("derives the same event id and expiry when the same acknowledgment is re-sent later", async () => {
    const h = await boot();
    const { sosEventId } = await submit(h);
    const { dutyAcknowledgement } = await h.sos.acknowledgeDuty(
      sosEventId,
      {},
      actor,
    );
    await settle(h);
    const committed = {
      sosEventId,
      driverId: DRIVER_ID,
      acknowledgedByActorId: ACTOR_ID,
      acknowledgedAt: dutyAcknowledgement.acknowledgedAt!,
    };
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5_000 });
    h.dispatcher.dispatchAcknowledged(committed);
    await settle(h);
    expect(fcmPosts).toHaveLength(2);
    for (const field of ["event_id", "expires_at"]) {
      expect(fcmPosts[1]!.body.message.data[field]).toBe(
        fcmPosts[0]!.body.message.data[field],
      );
    }

    // Past the five-minute window the news is stale; nothing is sent.
    vi.setSystemTime(Date.now() + 300_000);
    h.dispatcher.dispatchAcknowledged(committed);
    const deliveries = await settle(h);
    expect(deliveries[2]).toMatchObject({
      status: "rejected",
      reason: "instruction_expired",
    });
    expect(fcmPosts).toHaveLength(2);
  });

  it("still pushes once when the committed acknowledgment answers 503, and never again on retry", async () => {
    const h = await boot();
    const { sosEventId, incidentId } = await submit(h);
    // The Incident belongs to someone else when this call checks it, then moves
    // to the caller before the acknowledgment transaction locks the row. The
    // SOS commits for the caller, and converging the Incident then fails.
    await h.incidents.assignIncidentOwnerDurable(
      incidentId,
      OTHER_ACTOR_ID,
      undefined,
      otherActor,
    );
    db().onIncidentRead = () => {
      db().setIncidentOwner(db().committed, incidentId, ACTOR_ID);
      db().failIncidentOwnerWrite = true;
    };

    await expect(
      h.sos.acknowledgeDuty(sosEventId, {}, actor, "req-503"),
    ).rejects.toMatchObject({ code: "INCIDENT_HANDOVER_UNAVAILABLE" });
    await settle(h);
    expect(db().log.filter((entry) => entry !== "ROLLBACK")).toEqual([
      "COMMIT:ack",
      "FCM",
    ]);
    expect(
      storedEvent(sosEventId).duty_ack_snapshot.acknowledgedByActorId,
    ).toBe(ACTOR_ID);
    expect(fcmPosts).toHaveLength(1);
    expect(fcmPosts[0]!.body.message.token).toBe(`token-${DRIVER_ID}`);

    db().failIncidentOwnerWrite = false;
    // The first retry only refreshes this instance's stale Incident owner.
    await expect(
      h.sos.acknowledgeDuty(sosEventId, {}, actor, "retry-1"),
    ).rejects.toMatchObject({ code: "INCIDENT_HANDOVER_UNAVAILABLE" });
    const retry = await h.sos.acknowledgeDuty(sosEventId, {}, actor, "retry-2");
    await settle(h);
    expect(retry.wonAcknowledgement).toBe(true);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(fcmPosts).toHaveLength(1);
  });

  it("pushes once when the acknowledgment records the Incident's existing owner", async () => {
    const h = await boot();
    const { sosEventId, incidentId } = await submit(h);
    await h.incidents.assignIncidentOwnerDurable(
      incidentId,
      OTHER_ACTOR_ID,
      undefined,
      otherActor,
    );
    const result = await h.sos.acknowledgeDuty(sosEventId, {}, actor);
    await settle(h);
    expect(result.wonAcknowledgement).toBe(false);
    expect(result.dutyAcknowledgement.acknowledgedByActorId).toBe(
      OTHER_ACTOR_ID,
    );
    expect(fcmPosts).toHaveLength(1);
  });

  it("does not push when the acknowledgment rolls back", async () => {
    const h = await boot();
    const { sosEventId } = await submit(h);
    db().failAckUpdate = true;
    await expect(
      h.sos.acknowledgeDuty(sosEventId, {}, actor),
    ).rejects.toMatchObject({
      message: "ack update rejected",
      dutyCommitOutcome: "rolled_back",
    });
    await settle(h);
    expect(
      storedEvent(sosEventId).duty_ack_snapshot.acknowledgedByActorId,
    ).toBeNull();
    expect(h.send).not.toHaveBeenCalled();
    expect(fcmPosts).toHaveLength(0);
  });

  it.each(["lost", "rejected"] as const)(
    "does not push when the COMMIT outcome is unknown (%s)",
    async (fault) => {
      const h = await boot();
      const { sosEventId } = await submit(h);
      db().ackCommitFault = fault;
      await expect(
        h.sos.acknowledgeDuty(sosEventId, {}, actor),
      ).rejects.toMatchObject({ dutyCommitOutcome: "unknown" });
      await settle(h);
      expect(h.send).not.toHaveBeenCalled();

      // The retry pushes only if it is the one that really records the owner.
      await h.sos.acknowledgeDuty(sosEventId, {}, actor);
      await settle(h);
      expect(fcmPosts).toHaveLength(fault === "rejected" ? 1 : 0);
    },
  );

  it("does not push for a repeated or competing acknowledgment", async () => {
    const h = await boot();
    const { sosEventId } = await submit(h);
    const [first, second] = await Promise.all([
      h.sos.acknowledgeDuty(sosEventId, {}, actor),
      h.sos.acknowledgeDuty(sosEventId, {}, otherActor),
    ]);
    await h.sos.acknowledgeDuty(sosEventId, {}, actor);
    await settle(h);
    expect([first, second].map((item) => item.wonAcknowledgement)).toEqual([
      true,
      false,
    ]);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(fcmPosts).toHaveLength(1);
  });

  it("does not push from a replica that loses the database race", async () => {
    const winner = await boot();
    const { sosEventId } = await submit(winner);
    // Boots with the unacknowledged event, so its cache is stale below.
    const loser = await boot();
    await winner.sos.acknowledgeDuty(sosEventId, {}, actor);
    await settle(winner);
    const result = await loser.sos.acknowledgeDuty(sosEventId, {}, otherActor);
    await settle(loser);
    expect(result.wonAcknowledgement).toBe(false);
    expect(result.dutyAcknowledgement.acknowledgedByActorId).toBe(ACTOR_ID);
    expect(winner.send).toHaveBeenCalledTimes(1);
    expect(loser.send).not.toHaveBeenCalled();
    expect(fcmPosts).toHaveLength(1);
  });

  const staleStates: Array<[string, (row: Row) => void]> = [
    [
      "another duty owner",
      (row) => {
        row.duty_ack_snapshot.acknowledgedByActorId = OTHER_ACTOR_ID;
      },
    ],
    [
      "another acknowledgment time",
      (row) => {
        row.duty_ack_snapshot.acknowledgedAt = "2026-01-01T00:00:00.000Z";
      },
    ],
    ["no acknowledgment", (row) => (row.duty_ack_snapshot = {})],
    ["another driver", (row) => (row.driver_id = OTHER_DRIVER_ID)],
    ["status resolved", (row) => (row.status = "resolved")],
    ["status closed", (row) => (row.status = "closed")],
    [
      "status false_alarm_dismissed",
      (row) => (row.status = "false_alarm_dismissed"),
    ],
    [
      "a dismissed false alarm under an open status",
      (row) => (row.false_alarm_snapshot = { dismissed: true }),
    ],
  ];

  it.each(staleStates)(
    "does not post when the first re-read finds %s",
    async (_label, mutate) => {
      const h = await boot();
      const { sosEventId } = await submit(h);
      db().onAckCommitted = () => mutate(storedEvent(sosEventId));
      await h.sos.acknowledgeDuty(sosEventId, {}, actor);
      const [delivery] = await settle(h);
      expect(delivery).toMatchObject({
        status: "rejected",
        reason: "instruction_not_eligible",
      });
      expect(fcmPosts).toHaveLength(0);
    },
  );

  it.each(staleStates)(
    "does not post when the event becomes %s right before the send",
    async (_label, mutate) => {
      const gate = deferred();
      holdToken = gate.promise;
      const h = await boot();
      const { sosEventId } = await submit(h);
      await h.sos.acknowledgeDuty(sosEventId, {}, actor);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      mutate(storedEvent(sosEventId));
      gate.resolve();
      const [delivery] = await settle(h);
      expect(delivery).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
      });
      expect(fcmPosts).toHaveLength(0);
    },
  );

  it("still posts when the investigation has already started", async () => {
    const h = await boot();
    const { sosEventId } = await submit(h);
    db().onAckCommitted = () => {
      storedEvent(sosEventId).status = "investigating";
    };
    await h.sos.acknowledgeDuty(sosEventId, {}, actor);
    await settle(h);
    expect(fcmPosts).toHaveLength(1);
  });

  it.each([
    ["flag unset", undefined, "drts-driver-test"],
    ["flag off", "false", "drts-driver-test"],
    ["provider unconfigured", "true", ""],
  ])(
    "neither reads, sends nor audits when %s",
    async (_label, enabled, projectId) => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, enabled);
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, projectId);
      const h = await boot();
      const { sosEventId } = await submit(h);
      const recordAudit = vi.spyOn(h.audit, "recordAuditLog");
      const result = await h.sos.acknowledgeDuty(sosEventId, {}, actor);
      await settle(h);
      expect(result.wonAcknowledgement).toBe(true);
      expect(h.send).not.toHaveBeenCalled();
      expect(db().eventReads).toBe(0);
      expect(fetch).not.toHaveBeenCalled();
      expect(
        recordAudit.mock.calls.filter(
          ([entry]) => entry.actionName === "send_driver_urgent_push",
        ),
      ).toHaveLength(0);
    },
  );

  it("neither reads, sends nor audits without a database", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const h = await boot();
    const { sosEventId } = await submit(h);
    const reload = vi.spyOn(h.repository, "reloadEventState");
    const recordAudit = vi.spyOn(h.audit, "recordAuditLog");
    const result = await h.sos.acknowledgeDuty(sosEventId, {}, actor);
    await settle(h);
    expect(result.wonAcknowledgement).toBe(true);
    expect(h.send).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(
      recordAudit.mock.calls.filter(
        ([entry]) => entry.actionName === "send_driver_urgent_push",
      ),
    ).toHaveLength(0);
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["FCM HTTP 503", () => new Response("{}", { status: 503 })],
    [
      "FCM network rejection",
      () => Promise.reject(new Error("socket closed token-secret")),
    ],
  ])("returns the unchanged acknowledgment on %s", async (_label, fault) => {
    fcmResponse = fault;
    const h = await boot();
    const { sosEventId } = await submit(h);
    const result = await h.sos.acknowledgeDuty(
      sosEventId,
      { note: NOTE },
      actor,
    );
    const [delivery] = await settle(h);
    expect(result).toMatchObject({
      wonAcknowledgement: true,
      event: { status: "acknowledged" },
      dutyAcknowledgement: { acknowledgedByActorId: ACTOR_ID, note: NOTE },
    });
    expect(delivery.status).toBe("failed");
    expect(storedEvent(sosEventId).status).toBe("acknowledged");
    expect(unhandled).toEqual([]);
  });

  it("releases the event lock while the push provider hangs", async () => {
    const gate = deferred();
    fcmResponse = async () => {
      await gate.promise;
      return new Response("{}", { status: 503 });
    };
    const h = await boot();
    const { sosEventId } = await submit(h);
    const result = await h.sos.acknowledgeDuty(sosEventId, {}, actor);
    expect(result.wonAcknowledgement).toBe(true);
    await vi.waitFor(() => expect(fcmPosts).toHaveLength(1));
    // This readback needs the same per-event lock as the acknowledgment.
    const readback = await h.sos.getOwnEventForDriver(
      sosEventId,
      identity(DRIVER_ID, "driver"),
    );
    expect(readback.event.dutyAcknowledgement.acknowledgedByActorId).toBe(
      ACTOR_ID,
    );
    gate.resolve();
    await settle(h);
    expect(unhandled).toEqual([]);
  });

  it("logs only the error type when the re-read fails", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn");
    const h = await boot();
    const { sosEventId } = await submit(h);
    db().failEventReads = new TypeError(
      `row for ${ACTOR_ID} token-${DRIVER_ID}`,
    );
    const result = await h.sos.acknowledgeDuty(sosEventId, {}, actor);
    await settle(h);
    expect(result.wonAcknowledgement).toBe(true);
    expect(fcmPosts).toHaveLength(0);
    const messages = warn.mock.calls.map(([message]) => String(message));
    expect(messages).toContain(
      `SOS acknowledgment push failed for ${sosEventId}: TypeError`,
    );
    expect(messages.join("\n")).not.toContain(`token-${DRIVER_ID}`);
    expect(messages.join("\n")).not.toContain(ACTOR_ID);
    expect(unhandled).toEqual([]);
  });

  it("keeps the acknowledgment when the dispatcher itself throws", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn");
    const h = await boot();
    const { sosEventId } = await submit(h);
    vi.spyOn(h.dispatcher, "dispatchAcknowledged").mockImplementation(() => {
      throw new RangeError(`token-${DRIVER_ID}`);
    });
    const result = await h.sos.acknowledgeDuty(sosEventId, {}, actor);
    expect(result.wonAcknowledgement).toBe(true);
    const messages = warn.mock.calls.map(([message]) => String(message));
    expect(messages).toContain(
      `SOS acknowledgment push dispatch failed for ${sosEventId}: RangeError`,
    );
    expect(messages.join("\n")).not.toContain(`token-${DRIVER_ID}`);
  });
});
