import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { Module, type INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { EventEmitterModule } from "@nestjs/event-emitter";
import type { CreateIncidentCommand, IncidentRecord } from "@drts/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DatabaseService } from "../../src/common/db";
import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import {
  DRIVER_PUSH_FCM_ENABLED_ENV,
  DRIVER_PUSH_FCM_PROJECT_ID_ENV,
} from "../../src/modules/driver-profile/driver-push.provider";
import { DriverPushService } from "../../src/modules/driver-profile/driver-push.service";
import { DriverUrgentPushDispatcher } from "../../src/modules/incident/driver-urgent-push.dispatcher";
import { IncidentModule } from "../../src/modules/incident/incident.module";
import { IncidentRepository } from "../../src/modules/incident/incident.repository";
import { IncidentService } from "../../src/modules/incident/incident.service";

const REAL_DATABASE_URL = process.env.DATABASE_URL;
const DRIVER_ID = "driver-push-dispatch-001";
const BINDING_ID = "binding-push-dispatch-001";
const DEVICE_ID = "device-push-dispatch-001";
const DEVICE_TOKEN = "synthetic-dispatch-device-token-001";

type Row = Record<string, unknown>;
type Tables = { incidents: Map<string, Row>; suppressions: Map<string, Row> };

/** PostgreSQL boundary only: every SQL statement, payload, transaction and
 * eligibility decision comes from the production repositories. */
class FakeDatabase {
  committed: Tables = { incidents: new Map(), suppressions: new Map() };
  log: string[] = [];
  suppressionReads = 0;
  failCommit = false;
  failSuppressionWrite = false;
  failSuppressionRead = false;
  onCommitted: (() => void) | null = null;

  run(tables: Tables, sql: string, values: readonly unknown[]) {
    if (sql.includes("INSERT INTO ops.phase1_incidents")) {
      const id = String(values[0]);
      const record = JSON.parse(String(values[14]));
      tables.incidents.set(id, record);
      return [{ record }];
    }
    if (sql.includes("INSERT INTO ops.phase1_driver_matching_suppressions")) {
      if (this.failSuppressionWrite) throw new Error("suppression rejected");
      const inserted = !tables.suppressions.has(String(values[0]));
      tables.suppressions.set(String(values[0]), {
        source_incident_id: values[0],
        driver_id: values[1],
        active: values[2],
        reason_code: values[3],
        // timestamptz columns come back from pg as Date.
        expires_at: new Date(String(values[4])),
        lifted_at: values[5] ? new Date(String(values[5])) : null,
        updated_at: new Date(String(values[6])),
        record: JSON.parse(String(values[7])),
      });
      return [{ inserted }];
    }
    if (sql.includes("FROM ops.phase1_driver_matching_suppressions")) {
      if (!values.length) return [...tables.suppressions.values()];
      this.suppressionReads += 1;
      if (this.failSuppressionRead) throw new Error("read failed");
      const row = tables.suppressions.get(String(values[0]));
      return row ? [row] : [];
    }
    if (sql.includes("FROM ops.phase1_incidents"))
      return [...tables.incidents.entries()]
        .filter(([id]) => !values.length || id === values[0])
        .map(([, record]) => ({ record }));
    if (sql.includes("FROM ops.phase1_driver_profiles")) {
      const now = new Date().toISOString();
      return [
        {
          record: {
            driverId: DRIVER_ID,
            name: "Dispatch Driver",
            deviceBindings: [
              {
                bindingId: BINDING_ID,
                deviceId: DEVICE_ID,
                deviceLabel: "phone",
                status: "active",
                issuedAt: now,
                refreshedAt: now,
                revokedAt: null,
              },
            ],
            updatedAt: now,
          },
        },
      ];
    }
    if (sql.includes("FROM iam.driver_push_device_targets"))
      return values[0] === DRIVER_ID
        ? [
            {
              driver_id: DRIVER_ID,
              binding_id: BINDING_ID,
              device_id: DEVICE_ID,
              token: DEVICE_TOKEN,
              status: "active",
              platform: "android",
              binding_status: "active",
              binding_revoked_at: null,
            },
          ]
        : [];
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
      let pending: Tables = db().committed;
      return {
        query: async (sql: string, values: readonly unknown[] = []) => {
          if (sql === "BEGIN") {
            pending = {
              incidents: new Map(db().committed.incidents),
              suppressions: new Map(db().committed.suppressions),
            };
            return result([]);
          }
          if (sql === "COMMIT") {
            if (db().failCommit) throw new Error("commit rejected");
            db().committed = pending;
            db().log.push("COMMIT");
            db().onCommitted?.();
            return result([]);
          }
          if (sql === "ROLLBACK") {
            db().log.push("ROLLBACK");
            return result([]);
          }
          return result(db().run(pending, sql, values));
        },
        release: () => undefined,
      };
    }
    on() {}
    async end() {}
  }
  return { Pool, default: { Pool } };
});

// AppModule registers the emitter globally; everything else is IncidentModule.
@Module({ imports: [EventEmitterModule.forRoot(), IncidentModule] })
class IncidentTestModule {}

const command: CreateIncidentCommand = {
  title: "Collision",
  description: "Synthetic collision",
  category: "safety",
  severity: "high",
  reportedBy: "ops-user-001",
  relatedDriverId: DRIVER_ID,
};

const opsManager: BootstrapRequestIdentity = {
  authMode: "bootstrap_headers",
  actorType: "ops_user",
  actorId: "ops-mgr-001",
  realm: "ops",
  tenantId: null,
  roleFamilies: ["ops"],
  roles: ["ops_manager"],
  scopes: ["incident:read", "incident:write"],
  requestId: "req-ops-mgr",
};

describe("DRIVER-PUSH-NOTIFICATION-CODE-20261209-DEV-8 incident hold push", () => {
  const apps: INestApplicationContext[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  let fcmPosts: Array<{ url: string; body: any }>;
  let fcmResponse: () => Response | Promise<Response>;

  /** Production module graph; only `pg` and `fetch` are replaced. */
  async function boot() {
    const app = await NestFactory.createApplicationContext(IncidentTestModule, {
      logger: false,
      abortOnError: false,
    });
    apps.push(app);
    const push = app.get(DriverPushService);
    return {
      incidents: app.get(IncidentService),
      push,
      audit: app.get(AuditNotificationService),
      send: vi.spyOn(push, "sendUrgentInstruction"),
    };
  }

  /** Lets every background send reach its end before a negative assertion. */
  async function settle(send?: { mock: { results: { value: unknown }[] } }) {
    for (let i = 0; i < 5; i += 1)
      await new Promise((resolve) => setImmediate(resolve));
    const results = await Promise.allSettled(
      (send?.mock.results ?? []).map((item) => item.value),
    );
    await new Promise((resolve) => setImmediate(resolve));
    return results.map((item) =>
      item.status === "fulfilled" ? (item.value as any) : item.reason,
    );
  }

  beforeEach(() => {
    fake.current = new FakeDatabase();
    fcmPosts = [];
    fcmResponse = () =>
      Response.json({ name: "projects/drts-driver-test/messages/msg-001" });
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
    vi.stubEnv("DATABASE_URL", "postgresql://fake.invalid/unit");
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
    vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, "drts-driver-test");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        if (String(input).startsWith("http://metadata.google.internal/"))
          return Response.json(
            {
              access_token: "synthetic-access-token",
              token_type: "Bearer",
              expires_in: 3600,
            },
            { headers: { "metadata-flavor": "Google" } },
          );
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
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sends the committed incident_hold exactly once, after COMMIT", async () => {
    const { incidents, send } = await boot();
    const incident = await incidents.createIncidentForCommit(
      command,
      "req-create",
    );
    const [delivery] = await settle(send);

    const instructionId = `inst:suppression:incident:${incident.incidentId}`;
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({
      driverId: DRIVER_ID,
      requestId: "req-create",
      instruction: { kind: "incident_hold", instructionId },
    });
    expect(delivery).toMatchObject({ status: "accepted", instructionId });
    expect(fcmPosts).toHaveLength(1);
    expect(fcmPosts[0]!.body.message).toMatchObject({
      token: DEVICE_TOKEN,
      data: { kind: "incident_hold", instruction_id: instructionId },
    });
    expect(db().log).toEqual(["COMMIT", "FCM"]);
    // Initial authority read plus the late pre-send recheck.
    expect(db().suppressionReads).toBe(2);
  });

  it.each([
    ["flag off", "false", "drts-driver-test"],
    ["provider unconfigured", "true", ""],
  ])("stays silent with %s", async (_name, enabled, projectId) => {
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, enabled);
    vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, projectId);
    const { incidents, send, audit } = await boot();
    const recordAudit = vi.spyOn(audit, "recordAuditLog");
    const incident = await incidents.createIncidentForCommit(command);
    await settle(send);

    expect(incident).toMatchObject({
      status: "open",
      relatedDriverId: DRIVER_ID,
      matchingSuppression: { status: "active", reason: "incident_hold" },
    });
    expect(db().committed.incidents.has(incident.incidentId)).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(recordAudit.mock.calls.map(([log]) => log.actionName)).toEqual([
      "create_incident",
    ]);
  });

  it("does not send for an incident without a driver", async () => {
    const { incidents, send } = await boot();
    const withoutDriver = { ...command };
    delete withoutDriver.relatedDriverId;
    await incidents.createIncidentForCommit(withoutDriver);
    await settle(send);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["failCommit", "failSuppressionWrite"] as const)(
    "does not send when the transaction rolls back (%s)",
    async (fault) => {
      const { incidents, send } = await boot();
      db()[fault] = true;
      await expect(
        incidents.createIncidentForCommit(command),
      ).rejects.toThrow();
      await settle(send);
      expect(db().log).toEqual(["ROLLBACK"]);
      expect(send).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "FCM rejection",
      () => {
        fcmResponse = () => new Response("{}", { status: 503 });
      },
    ],
    [
      "FCM network error",
      () => {
        fcmResponse = () => Promise.reject(new Error("socket closed"));
      },
    ],
    [
      "suppression read failure",
      () => {
        db().failSuppressionRead = true;
      },
    ],
  ])("keeps the committed incident on %s", async (_name, fault) => {
    const { incidents, send } = await boot();
    fault();
    const incident = await incidents.createIncidentForCommit(command);
    await settle(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(db().committed.incidents.has(incident.incidentId)).toBe(true);
    expect(incidents.getIncident(incident.incidentId).status).toBe("open");
    expect(unhandled).toEqual([]);
  });

  it("survives a synchronous push service failure", async () => {
    const { incidents, push } = await boot();
    vi.spyOn(push, "isEnabled").mockImplementation(() => {
      throw new Error("broken configuration");
    });
    await expect(
      incidents.createIncidentForCommit(command),
    ).resolves.toMatchObject({ status: "open" });
    await settle();
    expect(unhandled).toEqual([]);
  });

  it("returns the incident without waiting for a hanging provider", async () => {
    const { incidents, send } = await boot();
    let release!: (response: Response) => void;
    fcmResponse = () => new Promise((resolve) => (release = resolve));
    await expect(
      incidents.createIncidentForCommit(command),
    ).resolves.toMatchObject({ status: "open" });
    await vi.waitFor(() => expect(fcmPosts).toHaveLength(1));
    release(new Response("{}", { status: 503 }));
    await settle(send);
    expect(unhandled).toEqual([]);
  });

  it.each([
    ["lifted", { active: false, lifted_at: new Date() }],
    ["expired", { expires_at: new Date(Date.now() - 1_000) }],
    ["reassigned to another driver", { driver_id: "driver-other" }],
    ["missing", null],
  ])(
    "does not post when the durable hold is already %s",
    async (_name, change) => {
      const { incidents, send } = await boot();
      // Another replica changes the row: this replica's memory stays active.
      db().onCommitted = () => {
        const holds = db().committed.suppressions;
        for (const [id, row] of holds)
          if (change) holds.set(id, { ...row, ...change });
          else holds.delete(id);
      };
      const incident = await incidents.createIncidentForCommit(command);
      const [delivery] = await settle(send);
      expect(incident.matchingSuppression?.status).toBe("active");
      expect(delivery).toMatchObject({
        status: "rejected",
        reason: "instruction_not_eligible",
      });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("does not resend when the same incident is committed again, on any replica", async () => {
    const first = await boot();
    const prepared = first.incidents.prepareIncident(command);
    await first.incidents.publishPreparedIncidentForCommit(prepared);
    await settle(first.send);
    await first.incidents.publishPreparedIncidentForCommit(prepared);
    await settle(first.send);

    const replica = await boot();
    await replica.incidents.publishPreparedIncidentForCommit(prepared);
    await settle(replica.send);

    expect(first.send).toHaveBeenCalledTimes(1);
    expect(replica.send).not.toHaveBeenCalled();
    expect(fcmPosts).toHaveLength(1);
  });

  it("does not push for extensions, updates or resolution", async () => {
    const { incidents, send } = await boot();
    const { incidentId } = await incidents.createIncidentForCommit(command);
    await settle(send);
    await incidents.extendMatchingSuppressionForCommit(
      incidentId,
      { reason: "Review pending", extendByHours: 4 },
      opsManager,
    );
    await incidents.updateIncidentForCommit(incidentId, {
      assignedTo: "ops-user-002",
    });
    await incidents.updateIncidentForCommit(incidentId, {
      status: "resolved",
      resolutionNote: "Handled",
    });
    await settle(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(fcmPosts).toHaveLength(1);
  });

  // Known gap: `registerPersistedIncident` receives no first-commit signal.
  // A client retry of one SOS that lands on another replica looks identical to
  // a first registration there, so pushing from it could notify twice.
  it("cannot tell an SOS replay from a first registration, so it does not push", async () => {
    const source = await boot();
    const sos: IncidentRecord =
      await source.incidents.createIncidentForCommit(command);
    await settle(source.send);
    source.send.mockClear();

    db().committed.incidents.clear();
    db().committed.suppressions.clear();
    const replicas = [await boot(), await boot()];
    for (const replica of replicas) {
      expect(replica.incidents.listIncidents()).toEqual([]);
      replica.incidents.registerPersistedIncident(sos, []);
      await settle(replica.send);
      expect(replica.send).not.toHaveBeenCalled();
    }
  });
});

// Hosted CI `product_api_unit` provides the migrated database; skipped on the
// VM per AGENTS.md. Proves the insert marker and timestamptz round trip that the
// fake above can only assume.
describe.skipIf(!REAL_DATABASE_URL)(
  "incident hold push authority against real PostgreSQL",
  () => {
    it("pushes only for the commit that inserted the hold and reads it back unchanged", async () => {
      const { Pool } = await vi.importActual<typeof import("pg")>("pg");
      const database = new DatabaseService(
        new Pool({ connectionString: REAL_DATABASE_URL }),
      );
      const incidentId = `INC-PUSH-${randomUUID()}`;
      try {
        const repository = new IncidentRepository(database);
        const delivered: unknown[] = [];
        const dispatcher = new DriverUrgentPushDispatcher(
          {
            isEnabled: () => true,
            sendUrgentInstruction: async (input: any) => {
              const latest = await input.resolveLatestInstruction({
                driverId: input.driverId,
              });
              delivered.push({
                sent: input.instruction,
                latest: latest.instruction,
              });
            },
          } as never,
          repository,
        );
        const service = new IncidentService(
          new AuditNotificationService(),
          repository,
          undefined,
          dispatcher,
        );
        const prepared = service.prepareIncident(command);
        prepared.incident.incidentId = incidentId;
        await service.publishPreparedIncidentForCommit(prepared);
        await vi.waitFor(() => expect(delivered).toHaveLength(1));
        const { sent, latest } = delivered[0] as any;
        expect(latest).toEqual(sent);

        await service.publishPreparedIncidentForCommit(prepared);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(delivered).toHaveLength(1);
      } finally {
        for (const [table, column] of [
          ["phase1_driver_matching_suppressions", "source_incident_id"],
          ["phase1_incident_timelines", "incident_id"],
          ["phase1_incidents", "incident_id"],
        ])
          await database.query(
            `DELETE FROM ops.${table} WHERE ${column} = $1`,
            [incidentId],
          );
        await database.onModuleDestroy();
      }
    });
  },
);
