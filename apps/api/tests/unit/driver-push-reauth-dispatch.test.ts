import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { Logger, Module, type INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { PLATFORM_CODE_FORWARDER_SANDBOX } from "@drts/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DatabaseModule, DatabaseService } from "../../src/common/db";
import { AuditNotificationModule } from "../../src/modules/audit-notification/audit-notification.module";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverLeaveModule } from "../../src/modules/driver-leave/driver-leave.module";
import { DriverProfileModule } from "../../src/modules/driver-profile/driver-profile.module";
import {
  DRIVER_PUSH_FCM_ENABLED_ENV,
  DRIVER_PUSH_FCM_PROJECT_ID_ENV,
} from "../../src/modules/driver-profile/driver-push.provider";
import { DriverPushService } from "../../src/modules/driver-profile/driver-push.service";
import { ForwarderService } from "../../src/modules/forwarder/forwarder.service";
import { SandboxAdapter } from "../../src/modules/forwarder/sandbox.adapter";
import { PlatformPresenceModule } from "../../src/modules/platform-presence/platform-presence.module";
import { PlatformPresenceRepository } from "../../src/modules/platform-presence/platform-presence.repository";
import { PlatformPresenceService } from "../../src/modules/platform-presence/platform-presence.service";

const REAL_DATABASE_URL = process.env.DATABASE_URL;
const PLATFORM = PLATFORM_CODE_FORWARDER_SANDBOX;
const DRIVER_ID = "driver-push-reauth-001";
const ACCOUNT_ID = "acct-private-reauth-001";
const BINDING_ID = "binding-push-reauth-001";
const DEVICE_ID = "device-push-reauth-001";
const DEVICE_TOKEN = "synthetic-reauth-device-token-001";
const HOUR_MS = 60 * 60 * 1000;

const hoursFromNow = (hours: number) =>
  new Date(Date.now() + hours * HOUR_MS).toISOString();
/** Moves the 73h test tokens inside the 72h re-auth window. */
const enterReauthWindow = () => vi.setSystemTime(Date.now() + 2 * HOUR_MS);

type Row = Record<string, any>;

/** PostgreSQL boundary only. It applies the SET semantics of the production
 * statements to one row at a time; the real-PostgreSQL suite below proves the
 * SQL itself, including under lock contention. */
class FakeDatabase {
  presences = new Map<string, Row>();
  log: string[] = [];
  presenceReads = 0;
  clockAheadMs = 0;
  failWrite = false;
  failRead = false;
  beforeUpdate: (() => void) | null = null;

  row(driverId = DRIVER_ID) {
    return this.presences.get(`${driverId}:${PLATFORM}`)!;
  }

  run(sql: string, values: readonly any[]): Row[] {
    if (sql.includes("INSERT INTO ops.phase1_platform_presence"))
      return this.bind(values);
    if (sql.includes("UPDATE ops.phase1_platform_presence")) {
      const hook = this.beforeUpdate;
      this.beforeUpdate = null;
      hook?.();
      if (this.failWrite) throw new Error(`write rejected for ${ACCOUNT_ID}`);
      const row = this.update(sql, values);
      if (row) this.log.push("WRITE");
      return row ? [row] : [];
    }
    if (sql.includes("FROM ops.phase1_platform_presence")) {
      this.presenceReads += 1;
      if (this.failRead) throw new Error(`read rejected for ${ACCOUNT_ID}`);
      return [...this.presences.values()].filter(
        (row) => row.driver_id === values[0],
      );
    }
    if (sql.includes("FROM ops.phase1_driver_profiles")) {
      const now = new Date().toISOString();
      return [
        {
          record: {
            driverId: DRIVER_ID,
            name: "Reauth Driver",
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

  private save(row: Row) {
    const saved = {
      ...row,
      updated_at: new Date(Date.now() + this.clockAheadMs),
    };
    this.presences.set(`${row.driver_id}:${row.platform_code}`, saved);
    return saved;
  }

  private bind(values: readonly any[]) {
    if (this.presences.get(`${values[0]}:${values[1]}`)?.account_id) return [];
    return [
      this.save({
        driver_id: values[0],
        platform_code: values[1],
        account_id: values[2],
        online_status: values[3],
        eligibility: values[4],
        token_expires_at: values[5],
        reauth_required: values[6],
        last_online_at: values[7],
        last_offline_at: values[8],
        last_heartbeat_at: values[9],
        record: JSON.parse(values[10]),
      }),
    ];
  }

  private update(sql: string, values: readonly any[]) {
    const row = this.presences.get(`${values[0]}:${values[1]}`);
    if (!row?.account_id || row.account_id !== values[2]) return null;
    if (!values.includes(row.record._bindingEpoch)) return null;
    if (sql.includes("account_id = NULL"))
      return this.save({
        ...row,
        account_id: null,
        online_status: "offline",
        token_expires_at: null,
        reauth_required: false,
        last_heartbeat_at: null,
        record: { ...row.record, _bindingEpoch: null, _rowVersion: 0 },
      });

    const status = /online_status = '(\w+)'/.exec(sql)?.[1];
    if (!status && values[7] !== String(row.record._rowVersion)) return null;
    const renews = sql.includes("token_expires_at = $4");
    const reauth = renews
      ? values[4]
      : row.reauth_required ||
        (status
          ? row.token_expires_at !== null && row.token_expires_at <= values[3]
          : values[4]);
    const live = (status ?? row.online_status) !== "offline";
    const event: Row = {};
    const version = row.record._rowVersion + 1;
    if (sql.includes("_reauthEventVersion") && reauth) {
      if (
        live &&
        (!row.reauth_required || row.record._reauthEventVersion === 0)
      )
        event._reauthEventVersion = version;
      else if (!row.reauth_required) event._reauthEventVersion = 0;
    }
    const now = new Date();
    return this.save({
      ...row,
      online_status: status ?? row.online_status,
      ...(renews ? { token_expires_at: values[3] } : {}),
      reauth_required: reauth,
      ...(status === "offline"
        ? { last_offline_at: now }
        : { last_heartbeat_at: now }),
      record: {
        ...row.record,
        ...event,
        _rowVersion: version,
      },
    });
  }
}

const fake = vi.hoisted(() => ({ current: null as unknown }));
const db = () => fake.current as FakeDatabase;

vi.mock("pg", () => {
  const result = (rows: unknown[]) => ({ rows, rowCount: rows.length });
  class Pool {
    async query(sql: string, values: readonly unknown[] = []) {
      return result(db().run(sql, values));
    }
    async connect() {
      return {
        query: async (sql: string, values: readonly unknown[] = []) =>
          result(db().run(sql, values)),
        release: () => undefined,
      };
    }
    on() {}
    async end() {}
  }
  return { Pool, default: { Pool } };
});

// The production providers without ForwarderModule, whose graph pulls in owned
// mobility. Module wiring itself is asserted separately below.
@Module({
  imports: [
    DatabaseModule,
    AuditNotificationModule,
    DriverProfileModule,
    DriverLeaveModule,
  ],
  providers: [
    ...Reflect.getMetadata("providers", PlatformPresenceModule),
    SandboxAdapter,
    { provide: ForwarderService, useValue: { listAdapterHealth: () => [] } },
  ],
})
class PresenceTestModule {}

describe("DRIVER-PUSH-NOTIFICATION-CODE-20261209-DEV-10 reauth push", () => {
  const apps: INestApplicationContext[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  let logged: string[];
  let fcmPosts: Array<{ url: string; body: any }>;
  let fcmResponse: () => Response | Promise<Response>;
  /** Awaited once, after the first authority read and before the late recheck. */
  let beforeCredential: () => unknown;

  /** Production services; only `pg`, `fetch` and forwarder health are replaced. */
  async function boot() {
    const app = await NestFactory.createApplicationContext(PresenceTestModule, {
      logger: false,
      abortOnError: false,
    });
    apps.push(app);
    const push = app.get(DriverPushService);
    return {
      presence: app.get(PlatformPresenceService),
      push,
      audit: app.get(AuditNotificationService),
      send: vi.spyOn(push, "sendUrgentInstruction"),
    };
  }

  /** Bound, online, reauthRequired=false, then the clock enters the window. */
  async function bootExpiring() {
    const booted = await boot();
    await booted.presence.bindAccount(DRIVER_ID, PLATFORM, ACCOUNT_ID);
    const online = await booted.presence.setOnline(
      DRIVER_ID,
      PLATFORM,
      hoursFromNow(73),
    );
    expect(online).toMatchObject({
      accountId: ACCOUNT_ID,
      bindingState: "bound_online",
      reauthRequired: false,
    });
    expect(booted.send).not.toHaveBeenCalled();
    enterReauthWindow();
    logged = [];
    db().log = [];
    return booted;
  }

  type Send = { mock: { results: { value: unknown }[] } };

  /** Lets every background send reach its end before a negative assertion. */
  async function settle(send?: Send) {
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
    vi.useFakeTimers({ toFake: ["Date"] });
    fake.current = new FakeDatabase();
    logged = [];
    fcmPosts = [];
    fcmResponse = () =>
      Response.json({ name: "projects/drts-driver-test/messages/msg-001" });
    beforeCredential = () => undefined;
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
    for (const level of ["log", "warn", "error", "debug"] as const)
      vi.spyOn(Logger.prototype, level).mockImplementation((...args) => {
        logged.push(args.map(String).join(" "));
      });
    vi.stubEnv("DATABASE_URL", "postgresql://fake.invalid/unit");
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
    vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, "drts-driver-test");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        if (String(input).startsWith("http://metadata.google.internal/")) {
          const hook = beforeCredential;
          beforeCredential = () => undefined;
          await hook();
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

  it("imports the push service into the production module", () => {
    expect(Reflect.getMetadata("imports", PlatformPresenceModule)).toContain(
      DriverProfileModule,
    );
  });

  it("sends reauth_required once, after the heartbeat write that first requires it", async () => {
    const { presence, send } = await bootExpiring();
    const effectiveAt = new Date().toISOString();
    const beat = await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    const [delivery] = await settle(send);

    expect(beat).toMatchObject({
      reauthRequired: true,
      bindingState: "reauth_required",
    });
    expect(db().row().reauth_required).toBe(true);
    const instructionId = `inst:platform:${DRIVER_ID}:${PLATFORM}:reauth_required`;
    expect(send).toHaveBeenCalledTimes(1);
    expect(delivery).toMatchObject({ status: "accepted", instructionId });
    expect(db().log).toEqual(["WRITE", "FCM"]);
    expect(fcmPosts[0]!.body.message).toMatchObject({
      token: DEVICE_TOKEN,
      data: {
        kind: "reauth_required",
        event: "driver.ops_instruction.reauth_required.v1",
        instruction_id: instructionId,
        platform_code: PLATFORM,
        effective_at: effectiveAt,
      },
    });
    expect(JSON.stringify(fcmPosts)).not.toContain(ACCOUNT_ID);

    for (let i = 0; i < 3; i += 1) {
      vi.setSystemTime(Date.now() + 30_000);
      await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    }
    await presence.setBusy(DRIVER_ID, PLATFORM);
    await presence.setOnline(DRIVER_ID, PLATFORM);
    await presence.setOffline(DRIVER_ID, PLATFORM);
    await presence.setOnline(DRIVER_ID, PLATFORM);
    await settle(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(fcmPosts).toHaveLength(1);
  });

  it.each(["setBusy", "setOnline"] as const)(
    "sends once when %s is the write that first requires it",
    async (write) => {
      const { presence, send } = await bootExpiring();
      await presence[write](DRIVER_ID, PLATFORM);
      await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
      const [delivery] = await settle(send);
      expect(send).toHaveBeenCalledTimes(1);
      expect(delivery).toMatchObject({ status: "accepted" });
      expect(fcmPosts).toHaveLength(1);
    },
  );

  it.each(["setBusy", "setOnline"] as const)(
    "holds an offline transition until %s brings the driver back",
    async (write) => {
      const { presence, send } = await bootExpiring();
      const offline = await presence.setOffline(DRIVER_ID, PLATFORM);
      expect(offline).toMatchObject({
        status: "offline",
        reauthRequired: true,
      });
      await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
      await settle(send);
      expect(db().row()).toMatchObject({
        online_status: "offline",
        reauth_required: true,
      });
      expect(send).not.toHaveBeenCalled();

      await presence[write](DRIVER_ID, PLATFORM);
      await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
      const [delivery] = await settle(send);
      expect(send).toHaveBeenCalledTimes(1);
      expect(delivery).toMatchObject({ status: "accepted" });
      expect(fcmPosts).toHaveLength(1);
    },
  );

  it("does not announce a requirement that was already stored", async () => {
    const { presence, send } = await bootExpiring();
    db().row().reauth_required = true;
    await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    await presence.setBusy(DRIVER_ID, PLATFORM);
    await presence.setOnline(DRIVER_ID, PLATFORM);
    await settle(send);
    expect(send).not.toHaveBeenCalled();
  });

  it("still delivers when later heartbeats move updatedAt during the send", async () => {
    const { presence, send } = await bootExpiring();
    beforeCredential = async () => {
      vi.setSystemTime(Date.now() + 30_000);
      await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    };
    const effectiveAt = new Date().toISOString();
    await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    const [delivery] = await settle(send);
    expect(db().row().updated_at.toISOString()).not.toBe(effectiveAt);
    expect(send).toHaveBeenCalledTimes(1);
    expect(delivery).toMatchObject({ status: "accepted" });
    expect(fcmPosts[0]!.body.message.data.effective_at).toBe(effectiveAt);
  });

  it("still delivers when the database clock runs ahead of this replica", async () => {
    const { presence, send } = await bootExpiring();
    db().clockAheadMs = 2_000;
    await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    const [delivery] = await settle(send);
    expect(delivery).toMatchObject({ status: "accepted" });
  });

  it("does not send when the write fails", async () => {
    const { presence, send } = await bootExpiring();
    db().failWrite = true;
    for (const write of ["recordHeartbeat", "setBusy", "setOnline"] as const)
      await expect(presence[write](DRIVER_ID, PLATFORM)).rejects.toThrow(
        "write rejected",
      );
    await settle(send);
    expect(send).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not send when the binding changed before the write", async () => {
    const { presence, send } = await bootExpiring();
    db().beforeUpdate = () => {
      db().row().record._bindingEpoch = randomUUID();
    };
    expect(await presence.recordHeartbeat(DRIVER_ID, PLATFORM)).toBeNull();
    await settle(send);
    expect(db().row().reauth_required).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  type Presence = PlatformPresenceService;
  it.each<[string, (presence: Presence) => Promise<unknown>]>([
    [
      "the driver re-authenticated",
      (presence) => presence.setOnline(DRIVER_ID, PLATFORM, hoursFromNow(200)),
    ],
    [
      "the account was unbound",
      (presence) => presence.unbindAccount(DRIVER_ID, PLATFORM),
    ],
    [
      "the same account was bound again",
      async (presence) => {
        await presence.unbindAccount(DRIVER_ID, PLATFORM);
        await presence.bindAccount(DRIVER_ID, PLATFORM, ACCOUNT_ID);
        await presence.setOnline(DRIVER_ID, PLATFORM, hoursFromNow(200));
      },
    ],
    [
      "the driver went offline",
      (presence) => presence.setOffline(DRIVER_ID, PLATFORM),
    ],
  ])("drops the reminder when %s before the send", async (_name, change) => {
    const { presence, send } = await bootExpiring();
    beforeCredential = () => change(presence);
    await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    const [delivery] = await settle(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(delivery).toMatchObject({
      status: "rejected",
      reason: "ineligible_before_send",
    });
    expect(fcmPosts).toEqual([]);
  });

  it("replaces a reminder that was resolved and required again before the send", async () => {
    const { presence, send } = await bootExpiring();
    beforeCredential = async () => {
      await presence.setOnline(DRIVER_ID, PLATFORM, hoursFromNow(200));
      vi.setSystemTime(Date.now() + 1_000);
      await presence.setOnline(DRIVER_ID, PLATFORM, hoursFromNow(1));
    };
    const firstEffectiveAt = new Date().toISOString();
    await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    const deliveries = await settle(send);
    await settle(send);
    expect(deliveries.map(({ status }) => status).sort()).toEqual([
      "accepted",
      "rejected",
    ]);
    expect(fcmPosts).toHaveLength(1);
    expect(fcmPosts[0]!.body.message.data.effective_at).not.toBe(
      firstEffectiveAt,
    );
  });

  it("announces the next requirement separately after a re-authentication", async () => {
    const { presence, send } = await bootExpiring();
    await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    await settle(send);
    await presence.setOnline(DRIVER_ID, PLATFORM, hoursFromNow(73));
    await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    await settle(send);
    expect(fcmPosts).toHaveLength(1);

    enterReauthWindow();
    await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    await settle(send);
    const eventIds = fcmPosts.map(({ body }) => body.message.data.event_id);
    expect(new Set(eventIds).size).toBe(2);
    expect(eventIds).toHaveLength(2);
  });

  it("announces once more when a rebound account enters the window again", async () => {
    const { presence, send } = await bootExpiring();
    await presence.setBusy(DRIVER_ID, PLATFORM);
    await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    await settle(send);
    expect(fcmPosts).toHaveLength(1);

    await presence.unbindAccount(DRIVER_ID, PLATFORM);
    await presence.bindAccount(DRIVER_ID, PLATFORM, ACCOUNT_ID);
    await presence.setOnline(DRIVER_ID, PLATFORM, hoursFromNow(73));
    await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    await settle(send);
    expect(fcmPosts).toHaveLength(1);

    enterReauthWindow();
    await presence.setBusy(DRIVER_ID, PLATFORM);
    await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    await presence.setOnline(DRIVER_ID, PLATFORM);
    await settle(send);
    const eventIds = fcmPosts.map(({ body }) => body.message.data.event_id);
    expect(new Set(eventIds).size).toBe(2);
    expect(eventIds).toHaveLength(2);
  });

  it.each([
    ["setBusy", "PLATFORM_ACCOUNT_NOT_BOUND"],
    ["setOnline", "PLATFORM_BINDING_CHANGED"],
    ["setOffline", "PLATFORM_BINDING_CHANGED"],
  ] as const)(
    "does not send when the binding changed before %s",
    async (write, code) => {
      const { presence, send } = await bootExpiring();
      db().beforeUpdate = () => {
        db().row().record._bindingEpoch = randomUUID();
      };
      await expect(presence[write](DRIVER_ID, PLATFORM)).rejects.toMatchObject({
        code,
      });
      await settle(send);
      expect(db().log).toEqual([]);
      expect(db().row().reauth_required).toBe(false);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(["setBusy", "setOffline"] as const)(
    "keeps the first notice for the retry when %s fails to write",
    async (write) => {
      const { presence, send } = await bootExpiring();
      db().failWrite = true;
      await expect(presence[write](DRIVER_ID, PLATFORM)).rejects.toThrow(
        "write rejected",
      );
      await settle(send);
      expect(send).not.toHaveBeenCalled();

      db().failWrite = false;
      await presence[write](DRIVER_ID, PLATFORM);
      await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
      await presence.setOnline(DRIVER_ID, PLATFORM);
      await settle(send);
      expect(send).toHaveBeenCalledTimes(1);
      expect(fcmPosts).toHaveLength(1);
    },
  );

  it.each([
    ["setBusy", "busy"],
    ["setOnline", "online"],
  ] as const)(
    "stores and returns the %s result when its own push fails",
    async (write, status) => {
      const { presence, send } = await bootExpiring();
      fcmResponse = () => Promise.reject(new Error("socket closed"));
      expect(await presence[write](DRIVER_ID, PLATFORM)).toMatchObject({
        status,
        reauthRequired: true,
      });
      await settle(send);
      expect(fcmPosts).toHaveLength(1);
      expect(db().row()).toMatchObject({
        online_status: status,
        reauth_required: true,
      });
      expect(unhandled).toEqual([]);
    },
  );

  it("stays silent for status writes with the flag off", async () => {
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "false");
    const { presence, send } = await bootExpiring();
    await presence.setOffline(DRIVER_ID, PLATFORM);
    await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    expect(await presence.setBusy(DRIVER_ID, PLATFORM)).toMatchObject({
      status: "busy",
      reauthRequired: true,
    });
    await settle(send);
    expect(send).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["flag off", "false", "drts-driver-test"],
    ["provider unconfigured", "true", ""],
  ])("stays silent with %s", async (_name, enabled, projectId) => {
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, enabled);
    vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, projectId);
    const { presence, send, audit } = await bootExpiring();
    const recordAudit = vi.spyOn(audit, "recordAuditLog");
    db().presenceReads = 0;
    expect(await presence.recordHeartbeat(DRIVER_ID, PLATFORM)).toMatchObject({
      reauthRequired: true,
    });
    await settle(send);
    expect(send).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(recordAudit).not.toHaveBeenCalled();
    expect(db().presenceReads).toBe(1);
  });

  it.each<[string, (push: DriverPushService) => void]>([
    [
      "FCM rejection",
      () => {
        fcmResponse = () => new Response("{}", { status: 503 });
      },
    ],
    [
      "FCM network error",
      () => {
        fcmResponse = () =>
          Promise.reject(new Error(`socket closed ${DEVICE_TOKEN}`));
      },
    ],
    [
      "authority read failure",
      () => {
        db().beforeUpdate = () => {
          db().failRead = true;
        };
      },
    ],
    [
      "synchronous push service failure",
      (push) => {
        vi.spyOn(push, "isEnabled").mockImplementation(() => {
          throw new Error(`broken configuration ${DEVICE_TOKEN}`);
        });
      },
    ],
  ])("keeps presence writes working on %s", async (_name, fault) => {
    const { presence, push, send } = await bootExpiring();
    fault(push);
    expect(await presence.recordHeartbeat(DRIVER_ID, PLATFORM)).toMatchObject({
      status: "online",
      reauthRequired: true,
    });
    await settle(send);
    db().failRead = false;
    expect(await presence.setBusy(DRIVER_ID, PLATFORM)).toMatchObject({
      status: "busy",
    });
    expect(await presence.setOffline(DRIVER_ID, PLATFORM)).toMatchObject({
      status: "offline",
    });
    await settle(send);
    expect(unhandled).toEqual([]);
    expect(logged.join("\n")).not.toMatch(
      new RegExp([ACCOUNT_ID, DEVICE_TOKEN, "access-token"].join("|")),
    );
  });

  it("logs a failed send by error type only", async () => {
    const { presence, send } = await bootExpiring();
    db().beforeUpdate = () => {
      db().failRead = true;
    };
    await presence.recordHeartbeat(DRIVER_ID, PLATFORM);
    await settle(send);
    expect(logged).toEqual([`Reauth push failed for ${PLATFORM}: Error`]);
  });

  it("returns the heartbeat without waiting for a hanging provider", async () => {
    const { presence, send } = await bootExpiring();
    let release!: (response: Response) => void;
    fcmResponse = () => new Promise((resolve) => (release = resolve));
    await expect(
      presence.recordHeartbeat(DRIVER_ID, PLATFORM),
    ).resolves.toMatchObject({ reauthRequired: true });
    await vi.waitFor(() => expect(fcmPosts).toHaveLength(1));
    release(new Response("{}", { status: 503 }));
    await settle(send);
    expect(unhandled).toEqual([]);
  });

  it("stays silent without a database to re-read", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const { presence, send } = await bootExpiring();
    expect(await presence.recordHeartbeat(DRIVER_ID, PLATFORM)).toMatchObject({
      reauthRequired: true,
    });
    await settle(send);
    expect(send).not.toHaveBeenCalled();
  });
});

// Proves the SQL the fake above can only assume. Runs wherever DATABASE_URL
// points at a migrated database, including hosted CI `product_api_unit`.
describe.skipIf(!REAL_DATABASE_URL)(
  "reauth push against real PostgreSQL",
  () => {
    const databases: DatabaseService[] = [];
    const driverIds: string[] = [];
    let pushes: Array<{ driverId: string; sent: any; latest: any }>;

    async function connect() {
      const { Pool } = await vi.importActual<typeof import("pg")>("pg");
      const database = new DatabaseService(
        new Pool({ connectionString: REAL_DATABASE_URL }),
      );
      databases.push(database);
      return database;
    }

    async function replica() {
      const { DriverReauthPushDispatcher } =
        await import("../../src/modules/platform-presence/driver-reauth-push.dispatcher");
      const repository = new PlatformPresenceRepository(await connect());
      return new PlatformPresenceService(
        repository,
        undefined,
        undefined,
        new SandboxAdapter(),
        undefined,
        new DriverReauthPushDispatcher(
          {
            isEnabled: () => true,
            sendUrgentInstruction: async ({
              driverId,
              instruction,
              resolveLatestInstruction,
            }: any) => {
              const latest = await resolveLatestInstruction({ driverId });
              pushes.push({ driverId, sent: instruction, latest });
            },
          } as never,
          repository,
        ),
      );
    }

    async function bindOnline(presence: PlatformPresenceService) {
      const driverId = `drv_${randomUUID().replaceAll("-", "")}`;
      driverIds.push(driverId);
      await presence.bindAccount(driverId, PLATFORM, `acct-${driverId}`);
      await presence.setOnline(driverId, PLATFORM, hoursFromNow(73));
      return driverId;
    }

    /** Fails if a push shows up late, not only if one is missing. */
    async function expectPushes(count: number) {
      await vi.waitFor(() => expect(pushes).toHaveLength(count));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(pushes).toHaveLength(count);
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      pushes = [];
    });

    afterEach(async () => {
      vi.useRealTimers();
      try {
        await databases[0]?.query(
          "DELETE FROM ops.phase1_platform_presence WHERE driver_id = ANY($1::text[])",
          [driverIds.splice(0)],
        );
      } finally {
        for (const database of databases.splice(0))
          await database.onModuleDestroy();
      }
    });

    it("announces a transition once and reads the same instruction back", async () => {
      const presence = await replica();
      const driverId = await bindOnline(presence);
      enterReauthWindow();
      const effectiveAt = new Date().toISOString();
      await presence.recordHeartbeat(driverId, PLATFORM);
      await expectPushes(1);
      const [{ sent, latest }] = pushes as [(typeof pushes)[0]];
      expect(sent).toMatchObject({
        driverId,
        kind: "reauth_required",
        platformCode: PLATFORM,
        effectiveAt,
      });
      expect(latest.instruction).toEqual(sent);
      expect(latest.presences).toEqual([
        expect.objectContaining({ driverId, status: "online" }),
      ]);

      await presence.recordHeartbeat(driverId, PLATFORM);
      await presence.setBusy(driverId, PLATFORM);
      await presence.setOnline(driverId, PLATFORM);
      await expectPushes(1);

      // A renewed token ends this requirement; the next one is its own event.
      await presence.setOnline(driverId, PLATFORM, hoursFromNow(73));
      await presence.recordHeartbeat(driverId, PLATFORM);
      await expectPushes(1);
      enterReauthWindow();
      await presence.setBusy(driverId, PLATFORM);
      await expectPushes(2);
      expect(pushes[1]!.sent.effectiveAt).not.toBe(effectiveAt);
    });

    it("announces a short-lived token supplied by setOnline once", async () => {
      const presence = await replica();
      const driverId = await bindOnline(presence);
      await presence.setOnline(driverId, PLATFORM, hoursFromNow(1));
      await presence.setOnline(driverId, PLATFORM, hoursFromNow(1));
      await presence.recordHeartbeat(driverId, PLATFORM);
      await expectPushes(1);
    });

    it.each(["setBusy", "setOnline"] as const)(
      "holds an offline transition until %s",
      async (write) => {
        const presence = await replica();
        const driverId = await bindOnline(presence);
        enterReauthWindow();
        await presence.setOffline(driverId, PLATFORM);
        await presence.setOffline(driverId, PLATFORM);
        await presence.recordHeartbeat(driverId, PLATFORM);
        await expectPushes(0);
        await presence[write](driverId, PLATFORM);
        await presence.recordHeartbeat(driverId, PLATFORM);
        await expectPushes(1);
      },
    );

    it("holds a transition made by a heartbeat while offline", async () => {
      const presence = await replica();
      const driverId = await bindOnline(presence);
      await presence.setOffline(driverId, PLATFORM);
      enterReauthWindow();
      expect(await presence.recordHeartbeat(driverId, PLATFORM)).toMatchObject({
        status: "offline",
        reauthRequired: true,
      });
      await expectPushes(0);
      await presence.setBusy(driverId, PLATFORM);
      await expectPushes(1);
    });

    it("announces once per binding after the same account is bound again", async () => {
      const presence = await replica();
      const driverId = await bindOnline(presence);
      enterReauthWindow();
      await presence.setBusy(driverId, PLATFORM);
      await presence.recordHeartbeat(driverId, PLATFORM);
      await expectPushes(1);

      await presence.unbindAccount(driverId, PLATFORM);
      await presence.bindAccount(driverId, PLATFORM, `acct-${driverId}`);
      await presence.setOnline(driverId, PLATFORM, hoursFromNow(73));
      await presence.recordHeartbeat(driverId, PLATFORM);
      await expectPushes(1);

      enterReauthWindow();
      await presence.setOffline(driverId, PLATFORM);
      await presence.recordHeartbeat(driverId, PLATFORM);
      await expectPushes(1);
      await presence.setBusy(driverId, PLATFORM);
      await presence.recordHeartbeat(driverId, PLATFORM);
      await expectPushes(2);
      expect(pushes[1]!.latest.instruction).toEqual(pushes[1]!.sent);
    });

    it("does not announce a requirement stored before this feature", async () => {
      const presence = await replica();
      const driverId = await bindOnline(presence);
      await databases[0]!.query(
        "UPDATE ops.phase1_platform_presence SET reauth_required = true WHERE driver_id = $1",
        [driverId],
      );
      await presence.recordHeartbeat(driverId, PLATFORM);
      await presence.setBusy(driverId, PLATFORM);
      await expectPushes(0);
    });

    // Rows with an account on a platform that has no bind flow yet.
    it("announces once for an account bound before bind epochs existed", async () => {
      const presence = await replica();
      const driverId = `drv_${randomUUID().replaceAll("-", "")}`;
      driverIds.push(driverId);
      await databases[0]!.query(
        `INSERT INTO ops.phase1_platform_presence
           (driver_id, platform_code, account_id, online_status, eligibility,
            token_expires_at, last_heartbeat_at, record)
         VALUES ($1, 'grab', $2, 'online', 'eligible', $3, $4, '{}'::jsonb)`,
        [driverId, `acct-${driverId}`, hoursFromNow(73), new Date()],
      );
      enterReauthWindow();
      await presence.recordHeartbeat(driverId, "grab");
      await presence.recordHeartbeat(driverId, "grab");
      await presence.setBusy(driverId, "grab");
      await expectPushes(1);
      expect(pushes[0]!.sent).toMatchObject({ platformCode: "grab" });
      expect(pushes[0]!.latest.instruction).toEqual(pushes[0]!.sent);
    });

    it.each<
      [
        string,
        Array<"recordHeartbeat" | "setBusy" | "setOnline" | "setOffline">,
      ]
    >([
      ["heartbeats", ["recordHeartbeat", "recordHeartbeat", "recordHeartbeat"]],
      ["status writes", ["setBusy", "setOnline", "setBusy", "setOnline"]],
      [
        "mixed writes",
        ["recordHeartbeat", "setBusy", "setOnline", "setOffline"],
      ],
    ])(
      "announces once when concurrent %s cross the window on separate replicas",
      async (_name, writes) => {
        const replicas = await Promise.all(writes.map(() => replica()));
        const driverId = await bindOnline(replicas[0]!);
        enterReauthWindow();

        // Queue every write behind one row lock, so each statement starts from
        // the same pre-transition snapshot.
        const control = await connect();
        const blocker = await control.connect();
        try {
          await blocker.query("BEGIN");
          await blocker.query(
            "SELECT 1 FROM ops.phase1_platform_presence WHERE driver_id = $1 FOR UPDATE",
            [driverId],
          );
          const { rows } = await blocker.query(
            "SELECT pg_backend_pid() AS pid",
          );
          const pending = Promise.all(
            writes.map((write, index) =>
              replicas[index]![write](driverId, PLATFORM),
            ),
          );
          await vi.waitFor(
            async () => {
              // Queued writers block on the lock holder or on each other.
              const waiting = await control.query<{ count: number }>(
                `WITH RECURSIVE blocked(pid) AS (
                   SELECT $1::int
                   UNION
                   SELECT activity.pid FROM pg_stat_activity activity
                   JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(activity.pid))
                 )
                 SELECT count(*)::int - 1 AS count FROM blocked`,
                [rows[0].pid],
              );
              expect(waiting.rows[0]!.count).toBe(writes.length);
            },
            { timeout: 5_000 },
          );
          await blocker.query("COMMIT");
          await pending;
        } finally {
          blocker.release();
        }
        // Whichever write landed last, bring the driver back once more.
        await replicas[0]!.setBusy(driverId, PLATFORM);
        await expectPushes(1);
      },
      20_000,
    );
  },
);
