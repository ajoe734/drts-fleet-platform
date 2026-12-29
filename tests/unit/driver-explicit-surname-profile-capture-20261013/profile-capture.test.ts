import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  CreateDriverProfileCommand,
  DriverProfileRecord,
  UpdateDriverProfileCommand,
} from "@drts/contracts";

import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { DriverProfileController } from "../../../apps/api/src/modules/driver-profile/driver-profile.controller";
import { DriverProfileRepository } from "../../../apps/api/src/modules/driver-profile/driver-profile.repository";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { RegulatoryRegistryRepository } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import {
  ApiClient,
  ApiClientError,
} from "../../../packages/api-client/src/index";

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  // Only the external DB boundary is simulated. Production repository performs
  // serialization and parsing; no replacement profile processor or SQL schema.
  const records = new Map<string, string>();
  const writes: Promise<unknown>[] = [];
  const query = vi.fn((sql: string, params?: unknown[]) => {
    if (!params) {
      expect(sql).toContain("FROM ops.phase1_driver_profiles");
      return Promise.resolve({
        rows: [...records.values()].map((json) => ({
          record: JSON.parse(json),
        })),
      });
    }
    if (sql.includes("WHERE driver_id = $1")) {
      const profile = records.get(params[0] as string);
      return Promise.resolve({
        rows: profile ? [{ record: JSON.parse(profile) }] : [],
      });
    }
    expect(sql).toContain("INSERT INTO ops.phase1_driver_profiles");
    expect(sql).toContain("$3::jsonb");
    expect(params).toHaveLength(3);
    const write = Promise.resolve().then(() => {
      records.set(params[0] as string, params[2] as string);
      return { rows: [] };
    });
    writes.push(write);
    return write;
  });
  const repository = new DriverProfileRepository({
    isEnabled: () => true,
    query,
  } as never);
  const audit = new AuditNotificationService();
  const service = new DriverProfileService(audit, repository);
  const settle = () => Promise.all(writes);
  const reload = async () => {
    await settle();
    const fresh = new DriverProfileService(
      new AuditNotificationService(),
      repository,
    );
    await fresh.onModuleInit();
    return fresh;
  };
  return { service, audit, repository, query, records, settle, reload };
}

function absent(profile: DriverProfileRecord) {
  expect(Object.hasOwn(profile, "driverSurname")).toBe(false);
  expect(JSON.stringify(profile)).not.toContain("driverSurname");
}

describe("explicit driver surname production profile capture", () => {
  it.each(["歐陽", "van der Fixture", "O’Fixture-Sample"])(
    "captures explicit %s through create and JSON reload without name inference",
    async (surname) => {
      const f = fixture();
      const command: CreateDriverProfileCommand = {
        name: "Unrelated synthetic display name",
        driverSurname: ` \t${surname}\n `,
      };
      const created = await f.service.createProfile(
        "drv-surname-new",
        command,
        "req-create",
      );
      expect(created.driverSurname).toBe(surname);
      expect(created.name).toBe(command.name);
      command.driverSurname = "Changed input";
      created.driverSurname = "Changed response";
      expect(f.service.getProfile("drv-surname-new").driverSurname).toBe(
        surname,
      );
      expect(
        f.service.findProfileForDriver("drv-surname-new")?.driverSurname,
      ).toBe(surname);
      const fresh = await f.reload();
      expect(fresh.getProfileForDriver("drv-surname-new").driverSurname).toBe(
        surname,
      );
      expect(JSON.parse(f.records.get("drv-surname-new")!).driverSurname).toBe(
        surname,
      );
      const log = f.audit.listAuditLogs()[0]!;
      expect(log).toMatchObject({
        actorId: "drv-surname-new",
        requestId: "req-create",
      });
      expect(JSON.stringify(log)).not.toContain(surname);
    },
  );

  it("captures explicit update and admin upsert; omission preserves it across reload", async () => {
    const f = fixture();
    const updated = await f.service.updateProfile("driver-demo-001", {
      driverSurname: "Compound Fixture",
    });
    expect(updated.driverId).toBe("drv-demo-001");
    expect(updated.driverSurname).toBe("Compound Fixture");
    const renamed = await f.service.updateProfile("driver-demo-001", {
      name: "Other Display Fixture",
    });
    expect(renamed.driverSurname).toBe("Compound Fixture");
    const admin = await f.service.upsertAdminProfile(" drv-demo-001 ", {
      name: "Admin Fixture",
    });
    expect(admin.driverSurname).toBe("Compound Fixture");
    expect(
      (
        await f.service.upsertAdminProfile("drv-demo-001", {
          name: "Admin Fixture",
          driverSurname: "Explicit Admin Fixture",
        })
      ).driverSurname,
    ).toBe("Explicit Admin Fixture");
    const fresh = await f.reload();
    expect(fresh.getProfile("driver-demo-001").driverSurname).toBe(
      "Explicit Admin Fixture",
    );
    absent(fresh.getProfile("driver-demo-002"));
  });

  it("keeps legacy absent on seed, empty, create, update, admin and persisted load", async () => {
    const f = fixture();
    absent(f.service.getProfile("driver-demo-001"));
    absent(f.service.getProfile("drv-empty"));
    absent(
      await f.service.createProfile("drv-legacy", {
        name: "歐陽 Synthetic Fixture",
      }),
    );
    absent(
      await f.service.updateProfile("drv-legacy", {
        name: "Changed legacy name",
      }),
    );
    absent(
      await f.service.upsertAdminProfile("drv-legacy", {
        name: "Legacy Admin Fixture",
      }),
    );
    absent((await f.reload()).getProfile("drv-legacy"));
  });

  it("keeps supplied internal whitespace and existing no-length-cap profile handling", async () => {
    const f = fixture();
    const surname = `van  der ${"Synthetic".repeat(40)}`;
    expect(
      (
        await f.service.updateProfile("drv-demo-001", {
          driverSurname: surname,
        })
      ).driverSurname,
    ).toBe(surname);
  });

  const invalid = [
    null,
    undefined,
    "",
    " \t\n ",
    42,
    false,
    [],
    {},
    ["Fixture"],
  ];
  describe.each(["create", "update", "admin"] as const)(
    "%s invalid input",
    (operation) => {
      it.each(invalid.map((value, index) => ({ value, index })))(
        "rejects supplied invalid value #$index without partial mutation or side effects",
        async ({ value }) => {
          const f = fixture();
          const auditWrites = vi.spyOn(f.audit, "recordAuditLog");
          const driverId = "drv-invalid-fixture";
          if (operation !== "create") {
            await f.service.createProfile(driverId, {
              name: "Before",
              driverSurname: "Retained Fixture",
            });
            await f.settle();
          }
          const before = f.service.getProfile(driverId);
          const beforeRecords = [...f.records];
          const beforeAudit = auditWrites.mock.calls.length;
          const beforeCalls = f.query.mock.calls.length;
          const command = {
            name: "Must not commit",
            phone: "changed",
            driverSurname: value,
          } as unknown as CreateDriverProfileCommand;
          const act = async () =>
            operation === "create"
              ? await f.service.createProfile(driverId, command)
              : operation === "update"
                ? await f.service.updateProfile(driverId, command)
                : await f.service.upsertAdminProfile(driverId, command);
          await expect(act()).rejects.toThrowError(ApiRequestError);
          try {
            await act();
          } catch (error) {
            expect(error).toMatchObject({ code: "INVALID_DRIVER_PROFILE" });
            expect((error as ApiRequestError).getStatus()).toBe(400);
            expect((error as ApiRequestError).getResponse()).toMatchObject({
              error: { details: { field: "driverSurname" } },
            });
          }
          // Empty profiles carry a generated timestamp; use actual existence for create.
          if (operation === "create")
            expect(f.service.findProfileForDriver(driverId)).toBeNull();
          else expect(f.service.getProfile(driverId)).toEqual(before);
          expect(f.query.mock.calls.length).toBe(beforeCalls);
          expect([...f.records]).toEqual(beforeRecords);
          expect(auditWrites.mock.calls.length).toBe(beforeAudit);
        },
      );
    },
  );

  it("retains driver identity binding and rejects missing identity", async () => {
    const f = fixture();
    const command = {
      name: "Fixture",
      driverSurname: "Explicit Fixture",
      driverId: "drv-victim",
    };
    expect((await f.service.createProfile("drv-bound", command)).driverId).toBe(
      "drv-bound",
    );
    absent(f.service.getProfile("drv-victim"));
    for (const actor of [null, undefined, " "]) {
      await expect(
        f.service.createProfile(actor, command),
      ).rejects.toThrowError(ApiRequestError);
      await expect(
        f.service.updateProfile(actor, command),
      ).rejects.toThrowError(ApiRequestError);
    }
  });

  it("preserves captured surname across existing device operations and returned clones", async () => {
    const f = fixture();
    await f.service.updateProfile("drv-demo-001", {
      driverSurname: "Device Fixture",
    });
    const bound = f.service.recordDeviceBinding("drv-demo-001", {
      bindingId: "fixture-binding",
      deviceId: "fixture-device",
      deviceLabel: "Fixture",
      status: "active",
      issuedAt: "2026-10-13T00:00:00Z",
      refreshedAt: "2026-10-13T00:00:00Z",
      revokedAt: null,
    });
    bound.driverSurname = "Mutation";
    f.service.recordDeviceBindingRefresh(
      "drv-demo-001",
      "fixture-binding",
      "2026-10-13T00:01:00Z",
    );
    f.service.recordDeviceBindingRevocation(
      "drv-demo-001",
      "fixture-binding",
      "2026-10-13T00:02:00Z",
    );
    expect(f.service.getProfileForDriver("drv-demo-001").driverSurname).toBe(
      "Device Fixture",
    );
  });

  it("awaits asynchronous persist: failure is propagated and reported", async () => {
    let rejectWrite!: (error: Error) => void;
    const pending = new Promise<void>((_resolve, reject) => {
      rejectWrite = reject;
    });
    const repository = new DriverProfileRepository({
      isEnabled: () => true,
      query: () => pending,
    } as never);
    const report = vi
      .spyOn(repository, "reportPersistenceFailure")
      .mockImplementation(() => {});
    const service = new DriverProfileService(
      new AuditNotificationService(),
      repository,
    );
    // Historical 96f6099e asserted early success here. This task fixes that
    // exact false-ACK boundary; preserve the same input/error/logging contract.
    const saved = service.createProfile("drv-async", {
      name: "Fixture",
      driverSurname: "Async Fixture",
    });
    await Promise.resolve();
    expect(service.findProfileForDriver("drv-async")).toBeNull();
    expect(report).not.toHaveBeenCalled();
    const error = new Error("Synthetic DB unavailable");
    rejectWrite(error);
    await expect(saved).rejects.toBe(error);
    expect(service.findProfileForDriver("drv-async")).toBeNull();
    expect(report).toHaveBeenCalledWith(error, "create_profile");
  });

  it("preserves omitted optional fields on existing upsertAdminProfile while honoring explicit null clears, updates, and new-profile defaults", async () => {
    const f = fixture();
    const upsertSpy = vi.spyOn(f.repository, "upsertWithPrevious");

    // Truly new profile initializes omitted fields to null.
    const brandNew = await f.service.upsertAdminProfile("drv-admin-new", {
      name: "Brand New Driver",
    });
    expect(brandNew).toMatchObject({
      driverId: "drv-admin-new",
      name: "Brand New Driver",
      phone: null,
      email: null,
      photoUrl: null,
      emergencyContact: null,
      bankAccount: null,
    });
    absent(brandNew);

    // Existing profile with all optional fields populated.
    const fullFields = {
      driverSurname: "Retained Surname",
      phone: "QA-02",
      email: "qa@example.invalid",
      photoUrl: "https://example.invalid/qa",
      emergencyContact: {
        name: "QA Contact",
        phone: "QA-03",
        relationship: "family",
      },
      bankAccount: {
        bankName: "QA Bank",
        accountName: "QA Driver",
        accountNumberMasked: "****0001",
      },
    };
    await f.service.createProfile("drv-admin-existing", {
      name: "QA Driver",
      ...fullFields,
    });
    await f.settle();
    upsertSpy.mockClear();

    // Omitting all 5 optional fields keeps them in both record and patch.
    const preserved = await f.service.upsertAdminProfile("drv-admin-existing", {
      name: "QA Driver Renamed",
    });
    expect(preserved).toMatchObject({
      name: "QA Driver Renamed",
      ...fullFields,
    });
    const omittedPatch = upsertSpy.mock.calls[0]?.[1];
    expect(omittedPatch).toEqual({ name: "QA Driver Renamed" });

    // Explicit null clears only specified fields and keeps omitted ones.
    const cleared = await f.service.upsertAdminProfile("drv-admin-existing", {
      name: "QA Driver Cleared",
      phone: null,
      photoUrl: null,
      emergencyContact: null,
    });
    expect(cleared).toMatchObject({
      name: "QA Driver Cleared",
      driverSurname: "Retained Surname",
      phone: null,
      email: "qa@example.invalid",
      photoUrl: null,
      emergencyContact: null,
      bankAccount: fullFields.bankAccount,
    });
    expect(upsertSpy.mock.calls[1]?.[1]).toEqual({
      name: "QA Driver Cleared",
      phone: null,
      photoUrl: null,
      emergencyContact: null,
    });
  });

  it("keeps committed updatedAt during concurrent readProfile and updateProfile while preserving synchronous device bindings", async () => {
    const preUpdateAt = "2026-12-29T01:00:00.000Z";
    const committedAt = "2026-12-29T01:00:05.000Z";
    const initialRecord: DriverProfileRecord = {
      driverId: "drv-conc-unit",
      name: "Alpha",
      phone: "1111111111",
      email: null,
      photoUrl: null,
      emergencyContact: null,
      bankAccount: null,
      deviceBindings: [],
      updatedAt: preUpdateAt,
    };
    let stored: DriverProfileRecord = { ...initialRecord };
    let resolveRead!: (value: {
      rows: Array<{ record: DriverProfileRecord }>;
    }) => void;
    let resolveWrite!: (value: {
      rows: Array<{ record: DriverProfileRecord }>;
    }) => void;
    let readStartedResolve!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      readStartedResolve = resolve;
    });
    let writeStartedResolve!: () => void;
    let writeStarted = new Promise<void>((resolve) => {
      writeStartedResolve = resolve;
    });
    const repository = new DriverProfileRepository({
      isEnabled: () => true,
      query: (sql: string, params?: unknown[]) => {
        if (!params) {
          return Promise.resolve({ rows: [{ record: stored }] });
        }
        if (sql.includes("WHERE driver_id = $1")) {
          readStartedResolve();
          return new Promise((resolve) => {
            resolveRead = resolve;
          });
        }
        writeStartedResolve();
        return new Promise((resolve) => {
          resolveWrite = resolve;
        });
      },
    } as never);
    const audit = new AuditNotificationService();
    const service = new DriverProfileService(audit, repository);
    await service.onModuleInit();

    const readPromise = service.readProfile("drv-conc-unit");
    await readStarted;
    const updatePromise = service.updateProfile("drv-conc-unit", {
      name: "Bravo",
    });
    await writeStarted;

    // Resolve the read while the write is still in flight; previously this
    // replaced the cached object and tricked saveProfile into reverting updatedAt.
    resolveRead({ rows: [{ record: { ...initialRecord } }] });
    await readPromise;

    stored = {
      ...initialRecord,
      name: "Bravo",
      updatedAt: committedAt,
    };
    resolveWrite({ rows: [{ record: { ...stored } }] });
    const updated = await updatePromise;
    expect(updated.name).toBe("Bravo");
    expect(updated.updatedAt).toBe(committedAt);
    const updateAudit = audit
      .listAuditLogs()
      .find((entry) => entry.actionName === "update_driver_profile");
    expect(updateAudit?.newValuesSummary).toMatchObject({
      updatedAt: committedAt,
    });

    // Verify a synchronous device binding write during a pending save is
    // still preserved locally while response/audit keep the committed snapshot.
    const secondCommitAt = "2026-12-29T01:00:10.000Z";
    writeStarted = new Promise<void>((resolve) => {
      writeStartedResolve = resolve;
    });
    const secondUpdatePromise = service.updateProfile("drv-conc-unit", {
      name: "Charlie",
    });
    await writeStarted;
    const binding = {
      bindingId: "bind-conc-1",
      deviceId: "dev-conc-1",
      deviceLabel: "Unit Device",
      status: "active" as const,
      issuedAt: "2026-12-29T01:00:08.000Z",
      refreshedAt: "2026-12-29T01:00:08.000Z",
      revokedAt: null,
    };
    service.recordDeviceBinding("drv-conc-unit", binding);
    const charlieRecord: DriverProfileRecord = {
      ...stored,
      name: "Charlie",
      updatedAt: secondCommitAt,
    };
    stored = { ...charlieRecord };
    const bindingStarted = new Promise<void>((resolve) => {
      writeStartedResolve = resolve;
    });
    const secondWriteResolve = resolveWrite;
    secondWriteResolve({ rows: [{ record: { ...charlieRecord } }] });
    const secondUpdated = await secondUpdatePromise;
    expect(secondUpdated.name).toBe("Charlie");
    expect(secondUpdated.updatedAt).toBe(secondCommitAt);

    // Wait for queued device binding persist write to start and resolve it.
    await bindingStarted;
    resolveWrite({
      rows: [
        {
          record: {
            ...charlieRecord,
            deviceBindings: [binding],
          },
        },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(service.getProfileForDriver("drv-conc-unit")).toMatchObject({
      name: "Charlie",
      deviceBindings: [binding],
    });
  });

  it("executes deviceBindingsOnly upsert as a single query without withTransaction while keeping profile updates transactional", async () => {
    const profile: DriverProfileRecord = {
      driverId: "drv-device-sql",
      name: "One",
      phone: "test-01",
      email: null,
      photoUrl: null,
      emergencyContact: null,
      bankAccount: null,
      deviceBindings: [
        {
          bindingId: "bind-sql-1",
          deviceId: "dev-sql-1",
          deviceLabel: "Device 1",
          status: "active",
          issuedAt: "2026-12-29T00:00:00.000Z",
          refreshedAt: "2026-12-29T00:00:00.000Z",
          revokedAt: null,
        },
      ],
      updatedAt: "2026-12-29T00:00:05.000Z",
    };
    const query = vi.fn().mockResolvedValue({ rows: [{ record: profile }] });
    const withTransaction = vi.fn(async (fn: (client: unknown) => unknown) =>
      fn({ query }),
    );
    const repository = new DriverProfileRepository({
      isEnabled: () => true,
      query,
      withTransaction,
    } as never);

    const savedBinding = await repository.upsert(profile, {
      deviceBindingsOnly: true,
    });
    expect(savedBinding).toEqual(profile);
    expect(withTransaction).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toContain("deviceBindings");

    query.mockClear();
    withTransaction.mockClear();

    const savedProfile = await repository.upsertWithPrevious(
      { ...profile, name: "Two" },
      { name: "Two" },
    );
    expect(savedProfile?.record).toEqual(profile);
    expect(withTransaction).toHaveBeenCalledTimes(1);
  });

  it("returns authoritative DB read on readProfile when refresh or revocation mutates local bindings in flight", async () => {
    const binding = {
      bindingId: "bind-read-race",
      deviceId: "dev-read-race",
      deviceLabel: "Race Device",
      status: "active" as const,
      issuedAt: "2026-12-29T00:00:00.000Z",
      refreshedAt: "2026-12-29T00:00:00.000Z",
      revokedAt: null,
    };
    const stale: DriverProfileRecord = {
      driverId: "drv-read-race",
      name: "QA Before",
      phone: "test-01",
      email: null,
      photoUrl: null,
      emergencyContact: null,
      bankAccount: null,
      deviceBindings: [binding],
      updatedAt: "2026-12-29T00:00:00.000Z",
    };
    const confirmed: DriverProfileRecord = {
      ...stale,
      name: "QA Confirmed",
      phone: "test-02",
      updatedAt: "2026-12-29T00:00:05.000Z",
    };
    let resolveFind!: (value: {
      rows: Array<{ record: DriverProfileRecord }>;
    }) => void;
    let findStartedResolve!: () => void;
    const findStarted = new Promise<void>((resolve) => {
      findStartedResolve = resolve;
    });
    const repository = new DriverProfileRepository({
      isEnabled: () => true,
      query: (sql: string, params?: unknown[]) => {
        if (!params) {
          return Promise.resolve({ rows: [{ record: stale }] });
        }
        if (sql.includes("WHERE driver_id = $1")) {
          findStartedResolve();
          return new Promise((resolve) => {
            resolveFind = resolve;
          });
        }
        return Promise.resolve({ rows: [{ record: confirmed }] });
      },
    } as never);
    const service = new DriverProfileService(
      new AuditNotificationService(),
      repository,
    );
    await service.onModuleInit();

    const readPromise = service.readProfile("drv-read-race");
    await findStarted;
    const refreshedAt = "2026-12-29T00:00:09.000Z";
    service.recordDeviceBindingRefresh(
      "drv-read-race",
      binding.bindingId,
      refreshedAt,
    );
    resolveFind({ rows: [{ record: confirmed }] });
    const readResult = await readPromise;
    expect(readResult.name).toBe("QA Confirmed");
    expect(readResult.phone).toBe("test-02");
    expect(service.getProfileForDriver("drv-read-race")).toMatchObject({
      name: "QA Confirmed",
      phone: "test-02",
      updatedAt: refreshedAt,
      deviceBindings: [{ ...binding, refreshedAt }],
    });
  });

  it("locks existing rows with FOR UPDATE, retries first-insert conflicts, and reports ambient transactions", async () => {
    const binding = {
      bindingId: "bind-first-race",
      deviceId: "dev-first-race",
      deviceLabel: "First Race",
      status: "active" as const,
      issuedAt: "2026-12-29T00:00:00.000Z",
      refreshedAt: "2026-12-29T00:00:00.000Z",
      revokedAt: null,
    };
    const concurrentRow: DriverProfileRecord = {
      driverId: "drv-for-update",
      name: "",
      phone: null,
      email: null,
      photoUrl: null,
      emergencyContact: null,
      bankAccount: null,
      deviceBindings: [binding],
      updatedAt: "2026-12-29T00:00:01.000Z",
    };
    const mergedRow: DriverProfileRecord = {
      ...concurrentRow,
      name: "Winner",
      updatedAt: "2026-12-29T00:00:02.000Z",
    };
    let selectCount = 0;
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("pg_advisory_xact_lock")) {
        return { rows: [] };
      }
      if (sql.includes("FOR UPDATE")) {
        selectCount += 1;
        return selectCount === 1
          ? { rows: [] }
          : { rows: [{ record: concurrentRow }] };
      }
      if (sql.includes("DO NOTHING")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("DO UPDATE")) {
        return { rows: [{ record: mergedRow }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const withTransaction = vi.fn(async (fn: (client: unknown) => unknown) =>
      fn({ query }),
    );
    let activeClient: unknown;
    const repository = new DriverProfileRepository({
      isEnabled: () => true,
      getActiveTransactionClient: () => activeClient,
      query,
      withTransaction,
    } as never);

    expect(repository.hasActiveTransaction()).toBe(false);
    activeClient = { query };
    expect(repository.hasActiveTransaction()).toBe(true);
    activeClient = undefined;

    const result = await repository.upsertWithPrevious(mergedRow, {
      name: "Winner",
    });
    expect(result).toEqual({ previous: concurrentRow, record: mergedRow });
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(query.mock.calls.map((call) => String(call[0]))).toEqual([
      expect.stringContaining("pg_advisory_xact_lock"),
      expect.stringContaining("FOR UPDATE"),
      expect.stringContaining("DO NOTHING"),
      expect.stringContaining("FOR UPDATE"),
      expect.stringContaining("DO UPDATE"),
    ]);

    // Existing row path uses SELECT ... FOR UPDATE then DO UPDATE directly.
    query.mockClear();
    const existingResult = await repository.upsertWithPrevious(mergedRow, {
      name: "Winner",
    });
    expect(existingResult).toEqual({
      previous: concurrentRow,
      record: mergedRow,
    });
    expect(query.mock.calls.map((call) => String(call[0]))).toEqual([
      expect.stringContaining("pg_advisory_xact_lock"),
      expect.stringContaining("FOR UPDATE"),
      expect.stringContaining("DO UPDATE"),
    ]);
  });

  it("bypasses profileWrites wait inside ambient transactions while preserving serialization outside transactions", async () => {
    const driverId = "drv-tx-bypass";
    const baseProfile: DriverProfileRecord = {
      driverId,
      name: "Alpha",
      phone: null,
      email: null,
      photoUrl: null,
      emergencyContact: null,
      bankAccount: null,
      deviceBindings: [],
      updatedAt: "2026-12-29T00:00:00.000Z",
    };
    let inTransaction = false;
    const txClient = {};
    let resolvePendingPatch!: () => void;
    let patchStartedResolve!: () => void;
    const patchStarted = new Promise<void>((resolve) => {
      patchStartedResolve = resolve;
    });
    const deviceUpsertCalls: number[] = [];
    const repository = new DriverProfileRepository({
      isEnabled: () => true,
      getActiveTransactionClient: () => (inTransaction ? txClient : undefined),
      query: async (sql: string, params?: unknown[]) => {
        if (!params) {
          return { rows: [{ record: baseProfile }] };
        }
        if (sql.includes("WHERE driver_id = $1")) {
          return { rows: [{ record: baseProfile }] };
        }
        if (sql.includes("deviceBindings")) {
          deviceUpsertCalls.push(deviceUpsertCalls.length + 1);
          return { rows: [{ record: baseProfile }] };
        }
        return { rows: [{ record: baseProfile }] };
      },
      withTransaction: async (
        fn: (client: { query: (sql: string) => Promise<unknown> }) => unknown,
      ) =>
        fn({
          query: vi.fn(async (sql: string) => {
            if (sql.includes("DO UPDATE")) {
              patchStartedResolve();
              await new Promise<void>((resolve) => {
                resolvePendingPatch = resolve;
              });
              return { rows: [{ record: { ...baseProfile, name: "Bravo" } }] };
            }
            if (sql.includes("FOR UPDATE")) {
              return { rows: [{ record: baseProfile }] };
            }
            return { rows: [] };
          }),
        }),
    } as never);
    const service = new DriverProfileService(
      new AuditNotificationService(),
      repository,
    );
    await service.onModuleInit();

    const patchPromise = service.updateProfile(driverId, { name: "Bravo" });
    await patchStarted;

    // Inside an ambient transaction, neither prepareProfileAuthority nor
    // recordDeviceBinding blocks on the pending profileWrites promise.
    inTransaction = true;
    await service.prepareProfileAuthority(driverId);
    service.recordDeviceBinding(driverId, {
      bindingId: "bind-tx-1",
      deviceId: "dev-tx-1",
      deviceLabel: "Tx Device",
      status: "active",
      issuedAt: "2026-12-29T00:00:01.000Z",
      refreshedAt: "2026-12-29T00:00:01.000Z",
      revokedAt: null,
    });
    await Promise.resolve();
    expect(deviceUpsertCalls).toHaveLength(1);

    // Outside a transaction, recordDeviceBinding waits behind pending profileWrites.
    inTransaction = false;
    let nonTxPrepareSettled = false;
    const nonTxPrepare = service
      .prepareProfileAuthority(driverId)
      .then(() => {
        nonTxPrepareSettled = true;
      });
    service.recordDeviceBinding(driverId, {
      bindingId: "bind-nontx-2",
      deviceId: "dev-nontx-2",
      deviceLabel: "Non-Tx Device",
      status: "active",
      issuedAt: "2026-12-29T00:00:02.000Z",
      refreshedAt: "2026-12-29T00:00:02.000Z",
      revokedAt: null,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(nonTxPrepareSettled).toBe(false);
    expect(deviceUpsertCalls).toHaveLength(1);

    resolvePendingPatch();
    await patchPromise;
    await nonTxPrepare;
    await new Promise((resolve) => setImmediate(resolve));
    expect(nonTxPrepareSettled).toBe(true);
    expect(deviceUpsertCalls).toHaveLength(2);
  });

  it("isolates transactional device-binding mutations from out-of-transaction GET cache refreshes", async () => {
    const driverId = "drv-tx-isolate";
    const bindingD0 = {
      bindingId: "bind-iso-d0",
      deviceId: "dev-iso-d0",
      deviceLabel: "Device 0",
      status: "active" as const,
      issuedAt: "2026-12-29T00:00:00.000Z",
      refreshedAt: "2026-12-29T00:00:00.000Z",
      revokedAt: null,
    };
    const bindingD1 = {
      bindingId: "bind-iso-d1",
      deviceId: "dev-iso-d1",
      deviceLabel: "Device 1",
      status: "active" as const,
      issuedAt: "2026-12-29T00:01:00.000Z",
      refreshedAt: "2026-12-29T00:01:00.000Z",
      revokedAt: null,
    };
    const committedRow: DriverProfileRecord = {
      driverId,
      name: "QA Confirmed",
      phone: "test-02",
      email: null,
      photoUrl: null,
      emergencyContact: null,
      bankAccount: null,
      deviceBindings: [bindingD0],
      updatedAt: "2026-12-29T00:00:00.000Z",
    };
    const txClient = {};
    let activeClient: object | undefined;
    const upsertPayloads: DriverProfileRecord[] = [];
    const repository = new DriverProfileRepository({
      isEnabled: () => true,
      getActiveTransactionClient: () => activeClient,
      query: async (sql: string, params?: unknown[]) => {
        if (!params) {
          return { rows: [{ record: committedRow }] };
        }
        if (sql.includes("WHERE driver_id = $1")) {
          // Out-of-transaction GET sees committed [D0 active] before tx commit.
          return { rows: [{ record: committedRow }] };
        }
        const written = JSON.parse(String(params[2])) as DriverProfileRecord;
        upsertPayloads.push(written);
        return { rows: [{ record: written }] };
      },
    } as never);
    const service = new DriverProfileService(
      new AuditNotificationService(),
      repository,
    );
    await service.onModuleInit();

    expect(repository.getActiveTransactionToken()).toBeUndefined();

    // Enter ambient transaction and revoke D0.
    activeClient = txClient;
    expect(repository.getActiveTransactionToken()).toBe(txClient);
    await service.prepareProfileAuthority(driverId);
    const revokedReturn = service.recordDeviceBindingRevocation(
      driverId,
      bindingD0.bindingId,
      "2026-12-29T00:00:30.000Z",
    );
    expect(revokedReturn.deviceBindings).toEqual([
      expect.objectContaining({
        bindingId: bindingD0.bindingId,
        status: "revoked",
      }),
    ]);
    await Promise.resolve();
    expect(upsertPayloads).toHaveLength(1);
    expect(upsertPayloads[0]?.deviceBindings[0]?.status).toBe("revoked");

    // Concurrent out-of-transaction GET reads committed [D0 active] and must
    // neither expose the uncommitted revocation nor poison the tx cache.
    activeClient = undefined;
    expect(repository.getActiveTransactionToken()).toBeUndefined();
    const outOfTxRead = await service.readProfile(driverId);
    expect(outOfTxRead.deviceBindings).toEqual([
      expect.objectContaining({
        bindingId: bindingD0.bindingId,
        status: "active",
      }),
    ]);

    // Back inside the same transaction, adding D1 preserves D0 as revoked.
    activeClient = txClient;
    const registeredReturn = service.recordDeviceBinding(driverId, bindingD1);
    expect(registeredReturn.deviceBindings).toEqual([
      expect.objectContaining({
        bindingId: bindingD1.bindingId,
        status: "active",
      }),
      expect.objectContaining({
        bindingId: bindingD0.bindingId,
        status: "revoked",
      }),
    ]);
    await Promise.resolve();
    expect(upsertPayloads).toHaveLength(2);
    expect(upsertPayloads[1]?.deviceBindings).toEqual([
      expect.objectContaining({
        bindingId: bindingD1.bindingId,
        status: "active",
      }),
      expect.objectContaining({
        bindingId: bindingD0.bindingId,
        status: "revoked",
      }),
    ]);
    // Outside the transaction, shared cache still reflects committed [D0 active].
    activeClient = undefined;
    expect(service.getProfileForDriver(driverId).deviceBindings).toEqual([
      expect.objectContaining({
        bindingId: bindingD0.bindingId,
        status: "active",
      }),
    ]);
  });

  it("refreshes committed profiles via prepareAllProfilesAuthority while respecting active tx and concurrent writes", async () => {
    const driverId = "drv-prepare-all";
    const otherDriverId = "drv-prepare-all-other";
    const bindingD0 = {
      bindingId: "bind-all-d0",
      deviceId: "dev-all-d0",
      deviceLabel: "Device 0",
      status: "active" as const,
      issuedAt: "2026-12-29T00:00:00.000Z",
      refreshedAt: "2026-12-29T00:00:00.000Z",
      revokedAt: null,
    };
    const bindingD1 = {
      bindingId: "bind-all-d1",
      deviceId: "dev-all-d1",
      deviceLabel: "Device 1",
      status: "active" as const,
      issuedAt: "2026-12-29T00:01:00.000Z",
      refreshedAt: "2026-12-29T00:01:00.000Z",
      revokedAt: null,
    };
    const initialRow: DriverProfileRecord = {
      driverId,
      name: "Initial Name",
      phone: "0900-000-001",
      email: null,
      photoUrl: null,
      emergencyContact: null,
      bankAccount: null,
      deviceBindings: [bindingD0],
      updatedAt: "2026-12-29T00:00:00.000Z",
    };
    const committedAfterRebind: DriverProfileRecord = {
      ...initialRow,
      name: "Confirmed Name",
      phone: "0900-000-002",
      deviceBindings: [bindingD1, { ...bindingD0, status: "revoked", revokedAt: "2026-12-29T00:01:00.000Z" }],
      updatedAt: "2026-12-29T00:01:00.000Z",
    };
    const otherRow: DriverProfileRecord = {
      driverId: otherDriverId,
      name: "Other Initial",
      phone: null,
      email: null,
      photoUrl: null,
      emergencyContact: null,
      bankAccount: null,
      deviceBindings: [],
      updatedAt: "2026-12-29T00:00:00.000Z",
    };
    const stored = new Map<string, DriverProfileRecord>([
      [driverId, initialRow],
      [otherDriverId, otherRow],
    ]);
    let activeClient: object | undefined;
    let loadAllGate: Promise<void> | null = null;
    let loadAllCalls = 0;

    const repository = new DriverProfileRepository({
      isEnabled: () => true,
      getActiveTransactionClient: () => activeClient,
      query: async (sql: string, params?: unknown[]) => {
        if (!params) {
          loadAllCalls += 1;
          if (loadAllGate) {
            await loadAllGate;
          }
          return { rows: [...stored.values()].map((record) => ({ record })) };
        }
        if (sql.includes("WHERE driver_id = $1")) {
          const row = stored.get(String(params[0]));
          return { rows: row ? [{ record: row }] : [] };
        }
        const written = JSON.parse(String(params[2])) as DriverProfileRecord;
        stored.set(written.driverId, written);
        return { rows: [{ record: written }] };
      },
    } as never);
    const service = new DriverProfileService(
      new AuditNotificationService(),
      repository,
    );
    await service.onModuleInit();

    // 1. No-op inside an active transaction.
    activeClient = {};
    const callsBeforeTx = loadAllCalls;
    await service.prepareAllProfilesAuthority();
    expect(loadAllCalls).toBe(callsBeforeTx);
    activeClient = undefined;

    // 2. Refreshes stale cached profile after a commit.
    stored.set(driverId, committedAfterRebind);
    await service.prepareAllProfilesAuthority();
    const refreshed = service.findProfileForDriver(driverId);
    expect(refreshed?.name).toBe("Confirmed Name");
    expect(refreshed?.updatedAt).toBe("2026-12-29T00:01:00.000Z");
    expect(refreshed?.deviceBindings).toHaveLength(2);
    expect(refreshed?.deviceBindings[0]?.bindingId).toBe(bindingD1.bindingId);
    expect(refreshed?.deviceBindings[1]?.status).toBe("revoked");

    // 3. Does not overwrite a concurrent updateProfile or drop a concurrent
    // non-tx device binding mutation that occurred while loadAll() was in flight.
    let releaseLoadAll!: () => void;
    loadAllGate = new Promise<void>((resolve) => {
      releaseLoadAll = resolve;
    });
    const refreshPromise = service.prepareAllProfilesAuthority();
    await new Promise((resolve) => setImmediate(resolve));

    const updatedOther = await service.updateProfile(otherDriverId, {
      name: "Other Updated",
    });
    expect(updatedOther.name).toBe("Other Updated");

    const bindingD2 = {
      bindingId: "bind-all-d2",
      deviceId: "dev-all-d2",
      deviceLabel: "Device 2",
      status: "active" as const,
      issuedAt: "2026-12-29T00:02:00.000Z",
      refreshedAt: "2026-12-29T00:02:00.000Z",
      revokedAt: null,
    };
    service.recordDeviceBinding(driverId, bindingD2);
    releaseLoadAll();
    await refreshPromise;

    expect(service.findProfileForDriver(otherDriverId)?.name).toBe(
      "Other Updated",
    );
    const driverAfterRace = service.findProfileForDriver(driverId);
    expect(driverAfterRace?.deviceBindings[0]?.bindingId).toBe(
      bindingD2.bindingId,
    );
    expect(driverAfterRace?.deviceBindings).toHaveLength(3);
  });

  it("reports persisted profile authority status and preserves single-microtask workState persistence without a profile store", async () => {
    const audit = new AuditNotificationService();
    const noRepoService = new DriverProfileService(audit);
    expect(noRepoService.hasPersistedProfileAuthority()).toBe(false);

    const disabledRepo = new DriverProfileRepository({
      isEnabled: () => false,
    } as never);
    const disabledService = new DriverProfileService(audit, disabledRepo);
    expect(disabledService.hasPersistedProfileAuthority()).toBe(false);

    const enabledRepo = new DriverProfileRepository({
      isEnabled: () => true,
    } as never);
    const enabledService = new DriverProfileService(audit, enabledRepo);
    expect(enabledService.hasPersistedProfileAuthority()).toBe(true);

    const persistChanges = vi.fn(async () => undefined);
    const registryRepository = {
      isEnabled: vi.fn(() => true),
      loadState: vi.fn(async () => ({
        vehicles: [],
        drivers: [
          {
            driverId: "drv-sync-workstate",
            name: "Sync WorkState Driver",
            supportedServiceBuckets: ["standard_taxi"],
            workState: "offline",
            licensesValid: true,
          },
        ],
        supplyPairs: [],
        contracts: [],
        policies: [],
        exclusivities: [],
      })),
      persistChanges,
      reportPersistenceFailure: vi.fn(),
    };
    const registryService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      audit,
      noRepoService,
      registryRepository as never,
    );
    await registryService.onModuleInit();

    const updated = registryService.updateDriverWorkState(
      "drv-sync-workstate",
      { workState: "available" },
    );
    expect(updated.workState).toBe("available");
    await Promise.resolve();
    expect(persistChanges).toHaveBeenCalledTimes(1);
    expect(persistChanges).toHaveBeenCalledWith(
      expect.objectContaining({
        drivers: [
          expect.objectContaining({
            driverId: "drv-sync-workstate",
            workState: "available",
          }),
        ],
      }),
    );
  });

  it("captures early createDriver profileSave rejections without emitting unhandledRejection or rejectionHandled", async () => {
    const driverId = "drv-queued-dup-reject";
    const audit = new AuditNotificationService();
    const profileService = new DriverProfileService(audit);
    let releaseFirstMasterWrite: (() => void) | undefined;
    const firstWriteBlocked = new Promise<void>((resolve) => {
      releaseFirstMasterWrite = resolve;
    });
    let firstWriteStartedResolve: (() => void) | undefined;
    const firstWriteStarted = new Promise<void>((resolve) => {
      firstWriteStartedResolve = resolve;
    });

    const duplicateError = new ApiRequestError(
      409,
      "DRIVER_ALREADY_EXISTS",
      "A driver master record already exists for this driver.",
      { driverId },
    );
    const upsertSpy = vi
      .spyOn(profileService, "upsertAdminProfile")
      .mockRejectedValue(duplicateError);

    let persistCalls = 0;
    const registryRepository = {
      isEnabled: vi.fn(() => true),
      hasDriverCreateTransactionSupport: vi.fn(() => true),
      withDriverCreateTransaction: vi.fn(
        async (_id: string, work: (client: unknown) => Promise<unknown>) =>
          work({}),
      ),
      findDriverMasterWithExecutor: vi.fn(async () => null),
      insertDriverMasterWithExecutor: vi.fn(async () => false),
      loadState: vi.fn(async () => ({
        vehicles: [],
        drivers: [
          {
            driverId,
            name: "Queued Driver",
            supportedServiceBuckets: ["standard_taxi"],
            workState: "available",
            licensesValid: true,
            lifecycleStatus: "active",
            licenseExpiry: "2030-12-31T00:00:00.000Z",
          },
        ],
        supplyPairs: [],
        contracts: [],
        policies: [],
        exclusivities: [],
      })),
      persistChanges: vi.fn(async () => {
        persistCalls += 1;
        if (persistCalls === 1) {
          firstWriteStartedResolve?.();
          await firstWriteBlocked;
        }
      }),
      reportPersistenceFailure: vi.fn(),
    };
    const registryService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      audit,
      profileService,
      registryRepository as never,
    );
    await registryService.onModuleInit();

    const unhandled: unknown[] = [];
    const handled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    const onHandled = (promise: Promise<unknown>) => {
      handled.push(promise);
    };
    process.on("unhandledRejection", onUnhandled);
    process.on("rejectionHandled", onHandled);
    try {
      const renewalPromise = registryService.updateDriverLicenses(
        driverId,
        { licenseExpiry: "2031-12-31T00:00:00.000Z" },
        "req-renew-first",
      );
      await firstWriteStarted;

      const duplicateCreatePromise = registryService.createDriver(
        {
          driverId,
          name: "Queued Driver",
          lifecycleStatus: "active",
          licensesValid: true,
        },
        "req-dup-create",
      );
      expect(upsertSpy).toHaveBeenCalledTimes(1);

      // Give the rejected profileSave multiple turns to fire unhandledRejection
      // while the earlier master write is still holding the queue.
      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseFirstMasterWrite?.();

      const [renewalResult, duplicateResult] = await Promise.allSettled([
        renewalPromise,
        duplicateCreatePromise,
      ]);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(renewalResult.status).toBe("fulfilled");
      if (renewalResult.status === "fulfilled") {
        expect(renewalResult.value.licenseExpiry).toBe(
          "2031-12-31T00:00:00.000Z",
        );
      }
      expect(duplicateResult.status).toBe("rejected");
      if (duplicateResult.status === "rejected") {
        expect(duplicateResult.reason).toBe(duplicateError);
      }
      expect(unhandled).toEqual([]);
      expect(handled).toEqual([]);
    } finally {
      releaseFirstMasterWrite?.();
      process.off("unhandledRejection", onUnhandled);
      process.off("rejectionHandled", onHandled);
    }
  });

  it("skips awaiting driverMasterWrites inside an active tx and isolates tx driver authority reads", async () => {
    const driverId = "drv-tx-authority-isolation";
    const activeDriver = {
      driverId,
      name: "Tx Driver",
      supportedServiceBuckets: ["standard_taxi"] as (
        | "standard_taxi"
        | "business_dispatch"
      )[],
      workState: "available" as const,
      licensesValid: true,
      licenseExpiry: "2030-12-31T00:00:00.000Z",
      professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
      taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
      lifecycleStatus: "active" as const,
      eligibilityBlockedReasons: [] as string[],
      dispatchEligible: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      activatedAt: "2026-01-01T00:00:00.000Z",
      suspendedAt: null,
      retiredAt: null,
      profileUpdatedAt: null,
      deviceBindings: [] as [],
    };
    let dbDriver: typeof activeDriver | null = {
      ...activeDriver,
      lifecycleStatus: "suspended" as unknown as "active",
    };
    let activeTxToken: object | undefined;
    let releaseBlockedWrite: (() => void) | undefined;
    const blockedWrite = new Promise<void>((resolve) => {
      releaseBlockedWrite = resolve;
    });

    const audit = new AuditNotificationService();
    const profileService = new DriverProfileService(audit);
    const registryRepository = {
      isEnabled: () => true,
      getActiveTransactionToken: () => activeTxToken,
      hasActiveTransaction: () => Boolean(activeTxToken),
      loadState: async () => ({
        vehicles: [],
        drivers: [activeDriver],
        supplyPairs: [],
        contracts: [],
        policies: [],
        exclusivities: [],
        disclosureProfiles: [],
        driverCredentials: [],
      }),
      lockDriver: vi.fn(async () => dbDriver),
      loadDriverMatchingSuppressions: vi.fn(async () => []),
      persistChanges: vi.fn(async () => {
        await blockedWrite;
      }),
      reportPersistenceFailure: vi.fn(),
    };
    const registryService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      audit,
      profileService,
      registryRepository as never,
    );
    await registryService.onModuleInit();

    const pendingMasterWrite = registryService.updateDriverLicenses(driverId, {
      licenseExpiry: "2031-12-31T00:00:00.000Z",
    });

    try {
      // Inside tx: does NOT block on pendingMasterWrite, sees suspended DB state.
      activeTxToken = { tx: 1 };
      await registryService.prepareDriverAuthority(driverId);
      expect(() =>
        registryService.assertDriverAuthEligible(driverId),
      ).toThrowError(expect.objectContaining({ code: "DRIVER_AUTH_SUSPENDED" }));

      // Missing driver inside tx throws DRIVER_NOT_FOUND without falling back to shared cache.
      dbDriver = null;
      await expect(
        registryService.prepareDriverAuthority(driverId),
      ).rejects.toMatchObject({ code: "DRIVER_NOT_FOUND" });
      expect(() =>
        registryService.assertDriverAuthEligible(driverId),
      ).toThrowError(expect.objectContaining({ code: "DRIVER_NOT_FOUND" }));

      // listDriversByIdsForRead inside tx also skips pending driverMasterWrites.
      dbDriver = { ...activeDriver };
      const scoped = await registryService.listDriversByIdsForRead([driverId]);
      expect(scoped).toHaveLength(1);
      expect(scoped[0]?.driverId).toBe(driverId);

      // Once tx ends, shared cache remains untouched (active).
      activeTxToken = undefined;
      expect(() =>
        registryService.assertDriverAuthEligible(driverId),
      ).not.toThrow();
      expect(
        registryService.listDrivers().find((d) => d.driverId === driverId)
          ?.lifecycleStatus,
      ).toBe("active");
    } finally {
      activeTxToken = undefined;
      releaseBlockedWrite?.();
      await pendingMasterWrite;
    }
  });

  it("awaits driverMasterWrites outside a tx and preserves newer committed master writes on stale read refresh", async () => {
    const driverId = "drv-out-of-tx-version-guard";
    const baseDriver = {
      driverId,
      name: "Version Guard Driver",
      supportedServiceBuckets: ["standard_taxi"] as (
        | "standard_taxi"
        | "business_dispatch"
      )[],
      workState: "available" as const,
      licensesValid: true,
      licenseExpiry: "2030-12-31T00:00:00.000Z",
      professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
      taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
      lifecycleStatus: "active" as const,
      eligibilityBlockedReasons: [] as string[],
      dispatchEligible: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      activatedAt: "2026-01-01T00:00:00.000Z",
      suspendedAt: null,
      retiredAt: null,
      profileUpdatedAt: null,
      deviceBindings: [] as [],
    };
    const events: string[] = [];
    let releaseFirstWrite: (() => void) | undefined;
    const firstWriteBlocked = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    let releaseLockRead: (() => void) | undefined;
    const lockReadBlocked = new Promise<void>((resolve) => {
      releaseLockRead = resolve;
    });
    let lockReadCall = 0;

    const audit = new AuditNotificationService();
    const profileService = new DriverProfileService(audit);
    const registryRepository = {
      isEnabled: () => true,
      getActiveTransactionToken: () => undefined,
      hasActiveTransaction: () => false,
      loadState: async () => ({
        vehicles: [],
        drivers: [baseDriver],
        supplyPairs: [],
        contracts: [],
        policies: [],
        exclusivities: [],
        disclosureProfiles: [],
        driverCredentials: [],
      }),
      lockDriver: vi.fn(async () => {
        lockReadCall += 1;
        events.push(`lockDriver:${lockReadCall}`);
        if (lockReadCall === 2) {
          await lockReadBlocked;
          return { ...baseDriver, licenseExpiry: "2030-12-31T00:00:00.000Z" };
        }
        return { ...baseDriver, licenseExpiry: "2031-12-31T00:00:00.000Z" };
      }),
      persistChanges: vi.fn(async () => {
        events.push("persist:start");
        await firstWriteBlocked;
        events.push("persist:end");
      }),
      reportPersistenceFailure: vi.fn(),
    };
    const registryService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      audit,
      profileService,
      registryRepository as never,
    );
    await registryService.onModuleInit();

    // 1) Out-of-tx prepareDriverAuthority waits for pending driverMasterWrites.
    const writePromise = registryService.updateDriverLicenses(driverId, {
      licenseExpiry: "2031-12-31T00:00:00.000Z",
    });
    const prepPromise = registryService.prepareDriverAuthority(driverId);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(lockReadCall).toBe(0);
    releaseFirstWrite?.();
    await Promise.all([writePromise, prepPromise]);
    expect(events.indexOf("persist:end")).toBeLessThan(
      events.indexOf("lockDriver:1"),
    );

    // 2) Stale out-of-tx read finishing after a newer committed write does not clobber it.
    firstWriteBlocked.catch(() => {});
    const stalePrep = registryService.prepareDriverAuthority(driverId);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await registryService.updateDriverLicenses(driverId, {
      licenseExpiry: "2032-12-31T00:00:00.000Z",
    });
    releaseLockRead?.();
    await stalePrep;
    expect(
      registryService.listDrivers().find((d) => d.driverId === driverId)
        ?.licenseExpiry,
    ).toBe("2032-12-31T00:00:00.000Z");
  });

  it("refreshes committed drivers on prepareMatchingSuppressions while preserving newer local commits and skipping inside tx", async () => {
    const driverId = "drv-refresh-all-001";
    const otherId = "drv-refresh-all-002";
    const makeDriver = (id: string, expiry: string) => ({
      driverId: id,
      name: `Driver ${id}`,
      supportedServiceBuckets: ["standard_taxi"] as (
        | "standard_taxi"
        | "business_dispatch"
      )[],
      workState: "available" as const,
      licensesValid: true,
      licenseExpiry: expiry,
      professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
      taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
      lifecycleStatus: "active" as const,
      eligibilityBlockedReasons: [] as string[],
      dispatchEligible: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      activatedAt: "2026-01-01T00:00:00.000Z",
      suspendedAt: null,
      retiredAt: null,
      profileUpdatedAt: null,
      deviceBindings: [] as [],
    });
    let activeTxToken: object | undefined;
    let releaseListRead: (() => void) | undefined;
    let listReadStartedResolve: (() => void) | undefined;
    const listReadStarted = new Promise<void>((resolve) => {
      listReadStartedResolve = resolve;
    });
    const listReadGate = new Promise<void>((resolve) => {
      releaseListRead = resolve;
    });
    let listCallCount = 0;
    const dbDrivers = new Map<string, ReturnType<typeof makeDriver>>([
      [driverId, makeDriver(driverId, "2031-12-31T00:00:00.000Z")],
      [otherId, makeDriver(otherId, "2030-12-31T00:00:00.000Z")],
    ]);

    const audit = new AuditNotificationService();
    const profileService = new DriverProfileService(audit);
    const registryRepository = {
      isEnabled: () => true,
      getActiveTransactionToken: () => activeTxToken,
      hasActiveTransaction: () => Boolean(activeTxToken),
      loadState: async () => ({
        vehicles: [],
        drivers: [makeDriver(driverId, "2030-12-31T00:00:00.000Z")],
        supplyPairs: [],
        contracts: [],
        policies: [],
        exclusivities: [],
        disclosureProfiles: [],
        driverCredentials: [],
      }),
      loadDriverMatchingSuppressions: vi.fn(async () => []),
      listCommittedDrivers: vi.fn(async () => {
        listCallCount += 1;
        if (listCallCount === 2) {
          listReadStartedResolve?.();
          await listReadGate;
          return [makeDriver(driverId, "2030-12-31T00:00:00.000Z")];
        }
        return Array.from(dbDrivers.values());
      }),
      findCommittedDriver: vi.fn(
        async (id: string) => dbDrivers.get(id) ?? null,
      ),
      persistChanges: vi.fn(async (changes: { drivers?: unknown[] }) => {
        for (const raw of changes.drivers ?? []) {
          const rec = raw as ReturnType<typeof makeDriver>;
          dbDrivers.set(rec.driverId, rec);
        }
      }),
      reportPersistenceFailure: vi.fn(),
    };
    const registryService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      audit,
      profileService,
      registryRepository as never,
    );
    await registryService.onModuleInit();

    // 1) Full list refresh picks up external renewal and newly created driver.
    await registryService.prepareMatchingSuppressions();
    const afterRefresh = registryService.listDrivers();
    expect(
      afterRefresh.find((d) => d.driverId === driverId)?.licenseExpiry,
    ).toBe("2031-12-31T00:00:00.000Z");
    expect(afterRefresh.some((d) => d.driverId === otherId)).toBe(true);

    // 2) Concurrent newer local commit survives stale listCommittedDrivers response.
    const staleRefresh = registryService.prepareMatchingSuppressions();
    await listReadStarted;
    await registryService.updateDriverLicenses(driverId, {
      licenseExpiry: "2032-12-31T00:00:00.000Z",
    });
    releaseListRead?.();
    await staleRefresh;
    expect(
      registryService.listDrivers().find((d) => d.driverId === driverId)
        ?.licenseExpiry,
    ).toBe("2032-12-31T00:00:00.000Z");

    // 3) Inside active tx, prepareMatchingSuppressions skips listCommittedDrivers.
    const beforeTxCalls = listCallCount;
    activeTxToken = { tx: "skip-all-refresh" };
    await registryService.prepareMatchingSuppressions();
    expect(listCallCount).toBe(beforeTxCalls);
    activeTxToken = undefined;
  });

  it("skips listCommittedDrivers in prepareDispatchMatchingSuppressions and prepareDispatchSupply while still refreshing suppressions and DB-backed profiles", async () => {
    const audit = new AuditNotificationService();
    const profileService = new DriverProfileService(audit);
    const prepareAllProfilesAuthority = vi.fn(async () => undefined);
    Object.assign(profileService, {
      hasPersistedProfileAuthority: () => true,
      prepareAllProfilesAuthority,
    });
    const loadDriverMatchingSuppressions = vi.fn(async () => []);
    const listCommittedDrivers = vi.fn(async () => {
      throw new Error("listCommittedDrivers must not run during dispatch prep");
    });
    const findDispatchSupplyContext = vi.fn(async () => ({
      state: {
        vehicles: [],
        drivers: [],
        supplyPairs: [],
        contracts: [],
        policies: [],
        exclusivities: [],
        disclosureProfiles: [],
        driverCredentials: [],
      },
      locations: [],
    }));
    const listFleetPartnerOperatorMappings = vi.fn(async () => []);
    const registryRepository = {
      isEnabled: () => true,
      loadDriverMatchingSuppressions,
      listCommittedDrivers,
      findDispatchSupplyContext,
      listFleetPartnerOperatorMappings,
    };
    const registryService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      audit,
      profileService,
      registryRepository as never,
    );

    await registryService.prepareDispatchMatchingSuppressions();
    expect(loadDriverMatchingSuppressions).toHaveBeenCalledTimes(1);
    expect(prepareAllProfilesAuthority).toHaveBeenCalledTimes(1);
    expect(listCommittedDrivers).not.toHaveBeenCalled();

    await registryService.prepareDispatchSupply("standard_taxi");
    expect(loadDriverMatchingSuppressions).toHaveBeenCalledTimes(2);
    expect(prepareAllProfilesAuthority).toHaveBeenCalledTimes(2);
    expect(findDispatchSupplyContext).toHaveBeenCalledWith("standard_taxi");
    expect(listCommittedDrivers).not.toHaveBeenCalled();

    // Default prepareMatchingSuppressions() still refreshes driver masters.
    await expect(registryService.prepareMatchingSuppressions()).rejects.toThrow(
      "listCommittedDrivers must not run during dispatch prep",
    );
    expect(listCommittedDrivers).toHaveBeenCalledTimes(1);
  });

  it("loads committed rows for buckets/lifecycle/licenses writes without self-deadlock, inserts unknown drivers, and returns 404 when absent", async () => {
    const newId = "drv-master-write-unseen";
    const makeDriver = (id: string, expiry: string) => ({
      driverId: id,
      name: `Driver ${id}`,
      supportedServiceBuckets: ["standard_taxi"] as (
        | "standard_taxi"
        | "business_dispatch"
      )[],
      workState: "available" as const,
      licensesValid: true,
      licenseExpiry: expiry,
      professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
      taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
      lifecycleStatus: "active" as const,
      eligibilityBlockedReasons: [] as string[],
      dispatchEligible: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      activatedAt: "2026-01-01T00:00:00.000Z",
      suspendedAt: null,
      retiredAt: null,
      profileUpdatedAt: null,
      deviceBindings: [] as [],
    });
    const dbDrivers = new Map<string, ReturnType<typeof makeDriver>>([
      [newId, makeDriver(newId, "2031-12-31T00:00:00.000Z")],
    ]);

    const audit = new AuditNotificationService();
    const profileService = new DriverProfileService(audit);
    const registryRepository = {
      isEnabled: () => true,
      getActiveTransactionToken: () => undefined,
      hasActiveTransaction: () => false,
      loadState: async () => ({
        vehicles: [],
        drivers: [makeDriver("drv-seed-only", "2030-12-31T00:00:00.000Z")],
        supplyPairs: [],
        contracts: [],
        policies: [],
        exclusivities: [],
        disclosureProfiles: [],
        driverCredentials: [],
      }),
      findCommittedDriver: vi.fn(
        async (id: string) => dbDrivers.get(id) ?? null,
      ),
      persistChanges: vi.fn(async (changes: { drivers?: unknown[] }) => {
        for (const raw of changes.drivers ?? []) {
          const rec = raw as ReturnType<typeof makeDriver>;
          dbDrivers.set(rec.driverId, rec);
        }
      }),
      reportPersistenceFailure: vi.fn(),
    };
    const registryService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      audit,
      profileService,
      registryRepository as never,
    );
    await registryService.onModuleInit();

    expect(
      registryService.listDrivers().some((d) => d.driverId === newId),
    ).toBe(false);
    const updatedBuckets = await registryService.updateDriverServiceBuckets(
      newId,
      { supportedServiceBuckets: ["business_dispatch"] },
    );
    expect(updatedBuckets.licenseExpiry).toBe("2031-12-31T00:00:00.000Z");
    expect(updatedBuckets.supportedServiceBuckets).toEqual([
      "business_dispatch",
    ]);
    expect(
      registryService.listDrivers().find((d) => d.driverId === newId)
        ?.licenseExpiry,
    ).toBe("2031-12-31T00:00:00.000Z");

    const updatedLic = await registryService.updateDriverLicenses(newId, {
      professionalDriverLicenseExpiry: "2032-12-31T00:00:00.000Z",
    });
    expect(updatedLic.licenseExpiry).toBe("2031-12-31T00:00:00.000Z");
    expect(updatedLic.professionalDriverLicenseExpiry).toBe(
      "2032-12-31T00:00:00.000Z",
    );

    const updatedLifecycle = await registryService.updateDriverLifecycle(
      newId,
      { lifecycleStatus: "retired" },
    );
    expect(updatedLifecycle.licenseExpiry).toBe("2031-12-31T00:00:00.000Z");
    expect(updatedLifecycle.lifecycleStatus).toBe("retired");

    await expect(
      registryService.updateDriverServiceBuckets("drv-truly-missing", {
        supportedServiceBuckets: ["standard_taxi"],
      }),
    ).rejects.toMatchObject({ code: "DRIVER_NOT_FOUND", status: 404 });
    await expect(
      registryService.updateDriverLifecycle("drv-truly-missing", {
        lifecycleStatus: "active",
      }),
    ).rejects.toMatchObject({ code: "DRIVER_NOT_FOUND", status: 404 });
    await expect(
      registryService.updateDriverLicenses("drv-truly-missing", {
        licenseExpiry: "2033-12-31T00:00:00.000Z",
      }),
    ).rejects.toMatchObject({ code: "DRIVER_NOT_FOUND", status: 404 });
  });

  it("handles legacy driver master rows missing derived arrays inside tx cache while preserving rejections and rollback isolation", async () => {
    const driverId = "drv-legacy-tx-001";
    const baseLegacy = {
      driverId,
      name: "Historical Driver",
      supportedServiceBuckets: ["standard_taxi"],
      workState: "available",
      licensesValid: true,
      lifecycleStatus: "active",
    };
    let dbRow: Record<string, unknown> = { ...baseLegacy };
    let activeTxToken: object | undefined;

    const audit = new AuditNotificationService();
    const profileService = new DriverProfileService(audit);
    const registryRepository = {
      isEnabled: () => true,
      getActiveTransactionToken: () => activeTxToken,
      hasActiveTransaction: () => Boolean(activeTxToken),
      loadState: async () => ({
        vehicles: [],
        drivers: [
          {
            ...baseLegacy,
            eligibilityBlockedReasons: [],
            deviceBindings: [],
          },
        ],
        supplyPairs: [],
        contracts: [],
        policies: [],
        exclusivities: [],
        disclosureProfiles: [],
        driverCredentials: [],
      }),
      lockDriver: vi.fn(async () => dbRow),
      reportPersistenceFailure: vi.fn(),
    };
    const registryService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      audit,
      profileService,
      registryRepository as never,
    );
    await registryService.onModuleInit();

    activeTxToken = { tx: "legacy-1" };
    // Missing both arrays
    await expect(
      registryService.prepareDriverAuthority(driverId),
    ).resolves.toBeUndefined();
    expect(() =>
      registryService.assertDriverAuthEligible(driverId),
    ).not.toThrow();

    // Missing deviceBindings only
    dbRow = { ...baseLegacy, eligibilityBlockedReasons: [] };
    await expect(
      registryService.prepareDriverAuthority(driverId),
    ).resolves.toBeUndefined();
    expect(() =>
      registryService.assertDriverAuthEligible(driverId),
    ).not.toThrow();

    // Missing eligibilityBlockedReasons only
    dbRow = { ...baseLegacy, deviceBindings: [] };
    await expect(
      registryService.prepareDriverAuthority(driverId),
    ).resolves.toBeUndefined();
    expect(() =>
      registryService.assertDriverAuthEligible(driverId),
    ).not.toThrow();

    // Existing rejections stay enforced for legacy rows
    for (const [patch, expectedCode] of [
      [{ lifecycleStatus: "suspended" }, "DRIVER_AUTH_SUSPENDED"],
      [{ lifecycleStatus: "retired" }, "DRIVER_AUTH_REVOKED"],
      [{ licensesValid: false }, "DRIVER_CERT_INVALID"],
    ] as const) {
      dbRow = { ...baseLegacy, ...patch };
      await registryService.prepareDriverAuthority(driverId);
      expect(() =>
        registryService.assertDriverAuthEligible(driverId),
      ).toThrowError(expect.objectContaining({ code: expectedCode }));
    }

    // Exiting tx leaves shared cache active
    activeTxToken = undefined;
    expect(() =>
      registryService.assertDriverAuthEligible(driverId),
    ).not.toThrow();
    expect(
      registryService.listDrivers().find((d) => d.driverId === driverId)
        ?.lifecycleStatus,
    ).toBe("active");
  });
});

describe("actual SDK JSON transport to typed controller and repository", () => {
  it("captures explicit POST/PATCH and reloads GET through real producer paths", async () => {
    const f = fixture();
    let controller = new DriverProfileController(f.service);
    const identity: BootstrapRequestIdentity = {
      authMode: "bootstrap_headers",
      actorType: "driver_user",
      actorId: "drv-transport",
      realm: "driver",
      tenantId: null,
      roleFamilies: ["driver"],
      roles: [],
      scopes: ["driver:read", "driver:write"],
      requestId: null,
    };
    const wire: { method: string; body?: Record<string, unknown> }[] = [];
    // In-process fetch boundary: no HTTP server or guard execution. The SDK's
    // actual JSON body/envelope path and real controller/service/repository run.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        expect(url).toBe("https://example.invalid/api/driver/profile");
        const body = init.body ? JSON.parse(init.body as string) : undefined;
        wire.push({ method: init.method!, ...(body ? { body } : {}) });
        try {
          const result =
            init.method === "POST"
              ? await controller.createProfile(identity, body, "req-wire")
              : init.method === "PATCH"
                ? await controller.updateProfile(identity, body, "req-wire")
                : await controller.getProfile(identity, "req-wire");
          return new Response(JSON.stringify(result), { status: 200 });
        } catch (error) {
          if (!(error instanceof ApiRequestError)) throw error;
          return new Response(JSON.stringify(error.getResponse()), {
            status: error.getStatus(),
          });
        }
      }),
    );
    const client = new ApiClient({ baseUrl: "https://example.invalid" });
    const create: CreateDriverProfileCommand = {
      name: "Not the surname",
      driverSurname: " Wire Compound Fixture ",
    };
    expect((await client.createDriverProfile(create)).driverSurname).toBe(
      "Wire Compound Fixture",
    );
    expect(wire[0]).toEqual({ method: "POST", body: create });
    const patch: UpdateDriverProfileCommand = {
      driverSurname: "Wire Updated Fixture",
    };
    expect((await client.updateDriverProfile(patch)).driverSurname).toBe(
      "Wire Updated Fixture",
    );
    expect(wire[1]).toEqual({ method: "PATCH", body: patch });
    expect(
      (await client.updateDriverProfile({ name: "Renamed" })).driverSurname,
    ).toBe("Wire Updated Fixture");
    expect(Object.hasOwn(wire[2]!.body!, "driverSurname")).toBe(false);
    await expect(
      client.updateDriverProfile({
        driverSurname: null,
      } as unknown as UpdateDriverProfileCommand),
    ).rejects.toMatchObject({
      code: "INVALID_DRIVER_PROFILE",
      statusCode: 400,
    } satisfies Partial<ApiClientError>);
    controller = new DriverProfileController(await f.reload());
    expect((await client.getDriverProfile()).driverSurname).toBe(
      "Wire Updated Fixture",
    );
    expect((await client.getDriverProfile()).name).toBe("Renamed");
    expect(f.service.findProfileForDriver("drv-other")).toBeNull();
    identity.actorId = "drv-wire-legacy";
    absent(await client.createDriverProfile({ name: "Legacy Wire Fixture" }));
    controller = new DriverProfileController(await f.reload());
    absent(await client.getDriverProfile());
  });

  it("merges driver master updates inside a row-locked transaction after refreshing profile authority and publishes only after commit", async () => {
    const driverId = "drv-r14-locked-tx-001";
    const baseDriver = {
      driverId,
      name: "Locked Tx Driver",
      supportedServiceBuckets: ["standard_taxi"] as (
        | "standard_taxi"
        | "business_dispatch"
      )[],
      workState: "available" as const,
      licensesValid: true,
      licenseExpiry: "2030-12-31T00:00:00.000Z",
      professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
      taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
      lifecycleStatus: "active" as const,
      eligibilityBlockedReasons: [] as string[],
      dispatchEligible: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      activatedAt: "2026-01-01T00:00:00.000Z",
      suspendedAt: null,
      retiredAt: null,
      profileUpdatedAt: null,
      deviceBindings: [] as [],
    };
    let dbRow = { ...baseDriver };
    const events: string[] = [];
    let activeTxToken: object | undefined;
    let shouldFailSave = false;
    const saveError = new Error("simulated-tx-save-failure");
    let onPrepareProfile: (() => void) | undefined;

    const audit = new AuditNotificationService();
    const auditSpy = vi.spyOn(audit, "recordAuditLog");
    const profileService = new DriverProfileService(audit);
    vi.spyOn(profileService, "hasPersistedProfileAuthority").mockReturnValue(
      true,
    );
    vi.spyOn(profileService, "prepareProfileAuthority").mockImplementation(
      async () => {
        events.push("prepareProfileAuthority");
        onPrepareProfile?.();
      },
    );

    const registryRepository = {
      isEnabled: () => true,
      getActiveTransactionToken: () => activeTxToken,
      hasActiveTransaction: () => Boolean(activeTxToken),
      hasDriverMasterWriteTransactionSupport: () => true,
      withDriverMasterWriteTransaction: vi.fn(
        async <T>(work: (client: object) => Promise<T>): Promise<T> => {
          const prevToken = activeTxToken;
          const innerToken = { tx: "inner" };
          activeTxToken = innerToken;
          events.push("tx:begin");
          try {
            const result = await work(innerToken);
            events.push("tx:commit");
            return result;
          } catch (error) {
            events.push("tx:rollback");
            throw error;
          } finally {
            activeTxToken = prevToken;
          }
        },
      ),
      lockDriver: vi.fn(async (id: string, client?: object) => {
        events.push(client ? "lockDriver:forUpdate" : "lockDriver:plain");
        return id === driverId ? { ...dbRow } : null;
      }),
      saveDriverMasterWithExecutor: vi.fn(async (rec: typeof baseDriver) => {
        events.push("saveDriverMasterWithExecutor");
        if (shouldFailSave) {
          throw saveError;
        }
        dbRow = { ...rec };
      }),
      loadState: async () => ({
        vehicles: [],
        drivers: [baseDriver],
        supplyPairs: [],
        contracts: [],
        policies: [],
        exclusivities: [],
        disclosureProfiles: [],
        driverCredentials: [],
      }),
      persistChanges: vi.fn(async () => {
        throw new Error("should not call non-transactional persistChanges");
      }),
      reportPersistenceFailure: vi.fn(),
    };
    const registryService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      audit,
      profileService,
      registryRepository as never,
    );
    await registryService.onModuleInit();

    // 1) updateDriverServiceBuckets refreshes profile BEFORE tx, then merges onto locked suspended row.
    onPrepareProfile = () => {
      dbRow = {
        ...dbRow,
        lifecycleStatus: "suspended" as unknown as "active",
        workState: "suspended" as unknown as "available",
        dispatchEligible: false,
      };
    };
    const bucketRes = await registryService.updateDriverServiceBuckets(
      driverId,
      { supportedServiceBuckets: ["business_dispatch"] },
      "req-r14-bkt",
    );
    expect(events).toEqual([
      "prepareProfileAuthority",
      "tx:begin",
      "lockDriver:forUpdate",
      "saveDriverMasterWithExecutor",
      "tx:commit",
    ]);
    expect(bucketRes).toMatchObject({
      lifecycleStatus: "suspended",
      workState: "suspended",
      supportedServiceBuckets: ["business_dispatch"],
      dispatchEligible: false,
    });
    expect(
      registryService.listDrivers().find((d) => d.driverId === driverId),
    ).toMatchObject({
      lifecycleStatus: "suspended",
      workState: "suspended",
      supportedServiceBuckets: ["business_dispatch"],
      dispatchEligible: false,
    });
    expect(
      auditSpy.mock.calls.find(
        ([entry]) => entry.requestId === "req-r14-bkt",
      )?.[0],
    ).toMatchObject({
      actionName: "update_driver_service_buckets",
      oldValuesSummary: { supportedServiceBuckets: ["standard_taxi"] },
      newValuesSummary: {
        supportedServiceBuckets: ["business_dispatch"],
        reason: null,
      },
    });

    // 2) updateDriverWorkStateFromPersistence merges paused onto locked suspended row.
    events.length = 0;
    onPrepareProfile = undefined;
    const wsRes = await registryService.updateDriverWorkStateFromPersistence(
      driverId,
      { workState: "paused" },
    );
    expect(wsRes).toMatchObject({
      lifecycleStatus: "suspended",
      workState: "paused",
      supportedServiceBuckets: ["business_dispatch"],
      dispatchEligible: false,
    });
    expect(events).toEqual([
      "prepareProfileAuthority",
      "tx:begin",
      "lockDriver:forUpdate",
      "saveDriverMasterWithExecutor",
      "tx:commit",
    ]);

    // 3) updateDriverLicenses merges prof expiry while keeping concurrent licenseExpiry renewal.
    events.length = 0;
    onPrepareProfile = () => {
      dbRow = { ...dbRow, licenseExpiry: "2031-12-31T00:00:00.000Z" };
    };
    const licRes = await registryService.updateDriverLicenses(
      driverId,
      { professionalDriverLicenseExpiry: "2032-12-31T00:00:00.000Z" },
      "req-r14-lic",
    );
    expect(licRes).toMatchObject({
      lifecycleStatus: "suspended",
      workState: "paused",
      licenseExpiry: "2031-12-31T00:00:00.000Z",
      professionalDriverLicenseExpiry: "2032-12-31T00:00:00.000Z",
    });

    // 4) updateDriverLifecycle merges retired while keeping both renewals.
    onPrepareProfile = undefined;
    const lcRes = await registryService.updateDriverLifecycle(
      driverId,
      { lifecycleStatus: "retired" },
      "req-r14-lc",
    );
    expect(lcRes).toMatchObject({
      lifecycleStatus: "retired",
      workState: "offline",
      licenseExpiry: "2031-12-31T00:00:00.000Z",
      professionalDriverLicenseExpiry: "2032-12-31T00:00:00.000Z",
      dispatchEligible: false,
    });

    // 5) Rollback leaves in-memory cache unchanged, emits no audit, reports failure once.
    const beforeFail = registryService
      .listDrivers()
      .find((d) => d.driverId === driverId);
    const auditCountBefore = auditSpy.mock.calls.length;
    shouldFailSave = true;
    await expect(
      registryService.updateDriverServiceBuckets(driverId, {
        supportedServiceBuckets: ["standard_taxi"],
      }),
    ).rejects.toBe(saveError);
    expect(
      registryService.listDrivers().find((d) => d.driverId === driverId),
    ).toEqual(beforeFail);
    expect(auditSpy.mock.calls.length).toBe(auditCountBefore);
    expect(registryRepository.reportPersistenceFailure).toHaveBeenCalledTimes(
      1,
    );
    expect(registryRepository.reportPersistenceFailure).toHaveBeenCalledWith(
      saveError,
      "update_driver_service_buckets",
    );
    shouldFailSave = false;

    // 6) Outer ambient transaction stays isolated from shared cache.
    const outerToken = { tx: "outer" };
    activeTxToken = outerToken;
    const outerRes = await registryService.updateDriverServiceBuckets(
      driverId,
      { supportedServiceBuckets: ["standard_taxi"] },
    );
    expect(outerRes.supportedServiceBuckets).toEqual(["standard_taxi"]);
    activeTxToken = undefined;
    expect(
      registryService.listDrivers().find((d) => d.driverId === driverId)
        ?.supportedServiceBuckets,
    ).toEqual(["business_dispatch"]);

    // 7) Synchronous updateDriverWorkState keeps immediate local return and persists via locked tx.
    dbRow = {
      ...dbRow,
      lifecycleStatus: "suspended" as unknown as "active",
      supportedServiceBuckets: ["business_dispatch"],
    };
    const syncRes = registryService.updateDriverWorkState(driverId, {
      workState: "paused",
    });
    expect(syncRes.workState).toBe("paused");
    expect(syncRes).not.toHaveProperty("then");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(dbRow).toMatchObject({
      lifecycleStatus: "suspended",
      workState: "paused",
      supportedServiceBuckets: ["business_dispatch"],
    });
    expect(registryRepository.persistChanges).not.toHaveBeenCalled();
  });

  it("refreshes profile authority on the locked tx client after FOR UPDATE and isolates rollback and concurrent local profile writes", async () => {
    const driverId = "drv-r15-post-lock-profile-001";
    const d0 = {
      bindingId: "bind-d0",
      deviceId: "dev-0",
      deviceLabel: "Device 0",
      status: "active" as const,
      issuedAt: "2026-01-01T00:00:00.000Z",
      refreshedAt: "2026-01-01T00:00:00.000Z",
      revokedAt: null,
    };
    const d1 = {
      bindingId: "bind-d1",
      deviceId: "dev-1",
      deviceLabel: "Device 1",
      status: "active" as const,
      issuedAt: "2026-01-02T00:00:00.000Z",
      refreshedAt: "2026-01-02T00:00:00.000Z",
      revokedAt: null,
    };
    let dbProfile = {
      driverId,
      name: "R15 Driver",
      phone: "0900-000-001",
      email: null,
      photoUrl: null,
      emergencyContact: null,
      bankAccount: null,
      deviceBindings: [d0] as {
        bindingId: string;
        deviceId: string;
        deviceLabel: string;
        status: "active" | "revoked";
        issuedAt: string;
        refreshedAt: string;
        revokedAt: string | null;
      }[],
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    let dbDriver = {
      driverId,
      name: "R15 Driver",
      supportedServiceBuckets: ["standard_taxi"] as (
        | "standard_taxi"
        | "business_dispatch"
      )[],
      workState: "available" as const,
      licensesValid: true,
      licenseExpiry: "2030-12-31T00:00:00.000Z",
      professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
      taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
      lifecycleStatus: "active" as const,
      eligibilityBlockedReasons: [] as string[],
      dispatchEligible: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      activatedAt: "2026-01-01T00:00:00.000Z",
      suspendedAt: null,
      retiredAt: null,
      profileUpdatedAt: dbProfile.updatedAt,
      deviceBindings: [d0] as typeof dbProfile.deviceBindings,
    };
    const events: string[] = [];
    let activeTxToken: object | undefined;
    let shouldFailSave = false;
    let raceCommittedAfterPrepare = false;
    let mutateLocalCacheDuringTx = false;
    const txClient = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("ops.phase1_driver_profiles")) {
          events.push("profile:txClient");
          return { rows: [{ record: structuredClone(dbProfile) }] };
        }
        return { rows: [] };
      }),
    };

    const profileRepo = {
      isEnabled: () => true,
      getActiveTransactionToken: () => activeTxToken,
      hasActiveTransaction: () => Boolean(activeTxToken),
      loadAll: async () => [structuredClone(dbProfile)],
      findByDriverId: vi.fn(
        async (
          id: string,
          executor?: { query: (sql: string) => Promise<{ rows: unknown[] }> },
        ) => {
          if (id !== driverId) return null;
          if (executor) {
            const res = await executor.query(
              "SELECT record FROM ops.phase1_driver_profiles WHERE driver_id = $1",
            );
            return (
              (res.rows[0] as { record?: typeof dbProfile } | undefined)
                ?.record ?? null
            );
          }
          events.push("profile:pool");
          return structuredClone(dbProfile);
        },
      ),
      upsertWithPrevious: vi.fn(async (next: typeof dbProfile) => {
        dbProfile = structuredClone(next);
        return { previous: null, record: structuredClone(next) };
      }),
      reportPersistenceFailure: vi.fn(),
    };

    const audit = new AuditNotificationService();
    const auditSpy = vi.spyOn(audit, "recordAuditLog");
    const profileService = new DriverProfileService(
      audit,
      profileRepo as never,
    );
    await profileService.onModuleInit();
    const origPrepare =
      profileService.prepareProfileAuthority.bind(profileService);
    vi.spyOn(profileService, "prepareProfileAuthority").mockImplementation(
      async (id: string) => {
        await origPrepare(id);
        if (raceCommittedAfterPrepare) {
          raceCommittedAfterPrepare = false;
          dbProfile = {
            ...dbProfile,
            deviceBindings: [
              { ...d0, status: "revoked", revokedAt: "2026-01-02T00:00:00.000Z" },
              d1,
            ],
            updatedAt: "2026-01-02T00:00:00.000Z",
          };
          dbDriver = {
            ...dbDriver,
            licenseExpiry: "2031-12-31T00:00:00.000Z",
            profileUpdatedAt: "2026-01-02T00:00:00.000Z",
            deviceBindings: structuredClone(dbProfile.deviceBindings),
          };
        }
      },
    );

    const registryRepository = {
      isEnabled: () => true,
      getActiveTransactionToken: () => activeTxToken,
      hasActiveTransaction: () => Boolean(activeTxToken),
      hasDriverMasterWriteTransactionSupport: () => true,
      withDriverMasterWriteTransaction: vi.fn(
        async <T>(work: (client: object) => Promise<T>): Promise<T> => {
          const prev = activeTxToken;
          activeTxToken = txClient;
          events.push("tx:begin");
          try {
            const result = await work(txClient);
            events.push("tx:commit");
            return result;
          } catch (error) {
            events.push("tx:rollback");
            throw error;
          } finally {
            activeTxToken = prev;
          }
        },
      ),
      lockDriver: vi.fn(async (id: string, client?: object) => {
        events.push(client ? "lockDriver:forUpdate" : "lockDriver:plain");
        return id === driverId ? structuredClone(dbDriver) : null;
      }),
      saveDriverMasterWithExecutor: vi.fn(async (rec: typeof dbDriver) => {
        events.push("saveDriverMasterWithExecutor");
        if (mutateLocalCacheDuringTx) {
          mutateLocalCacheDuringTx = false;
          // Simulate a newer local profile update that published before tx commit sync.
          const savedToken = activeTxToken;
          activeTxToken = undefined;
          try {
            await profileService.updateProfile(driverId, {
              name: "Newer Local Name",
            });
          } finally {
            activeTxToken = savedToken;
          }
        }
        if (shouldFailSave) {
          throw new Error("r15-simulated-rollback");
        }
        dbDriver = structuredClone(rec);
      }),
      loadState: async () => ({
        vehicles: [],
        drivers: [structuredClone(dbDriver)],
        supplyPairs: [],
        contracts: [],
        policies: [],
        exclusivities: [],
        disclosureProfiles: [],
        driverCredentials: [],
      }),
      reportPersistenceFailure: vi.fn(),
    };
    const registryService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      audit,
      profileService,
      registryRepository as never,
    );
    await registryService.onModuleInit();

    // 1) Profile rebind committed after pre-lock prepareProfileAuthority is picked up on tx client after FOR UPDATE.
    raceCommittedAfterPrepare = true;
    const licRes = await registryService.updateDriverLicenses(
      driverId,
      { professionalDriverLicenseExpiry: "2032-12-31T00:00:00.000Z" },
      "req-r15-postlock",
    );
    expect(events).toEqual([
      "profile:pool",
      "tx:begin",
      "lockDriver:forUpdate",
      "profile:txClient",
      "saveDriverMasterWithExecutor",
      "tx:commit",
    ]);
    expect(licRes.deviceBindings).toHaveLength(2);
    expect(licRes.profileUpdatedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(dbDriver.deviceBindings).toHaveLength(2);
    const licAudit = auditSpy.mock.calls.find(
      ([entry]) => entry.requestId === "req-r15-postlock",
    )?.[0];
    expect(licAudit?.oldValuesSummary).toMatchObject({ deviceBindingCount: 2 });
    expect(licAudit?.newValuesSummary).toMatchObject({ deviceBindingCount: 2 });

    // 2) Transaction rollback does not leak the post-lock profile snapshot into shared cache.
    raceCommittedAfterPrepare = true;
    const preRollbackName = profileService.findProfileForDriver(driverId)?.name;
    let rollbackProfileOverride = false;
    const origFind = profileRepo.findByDriverId.getMockImplementation()!;
    profileRepo.findByDriverId.mockImplementation(async (id, executor) => {
      if (rollbackProfileOverride && executor && id === driverId) {
        return {
          ...dbProfile,
          name: "Uncommitted Rollback Name",
          updatedAt: "2026-01-03T00:00:00.000Z",
        };
      }
      return origFind(id, executor);
    });
    raceCommittedAfterPrepare = false;
    rollbackProfileOverride = true;
    shouldFailSave = true;
    await expect(
      registryService.updateDriverServiceBuckets(driverId, {
        supportedServiceBuckets: ["business_dispatch"],
      }),
    ).rejects.toThrow("r15-simulated-rollback");
    shouldFailSave = false;
    rollbackProfileOverride = false;
    profileRepo.findByDriverId.mockImplementation(origFind);
    expect(profileService.findProfileForDriver(driverId)?.name).toBe(
      preRollbackName,
    );

    // 3) Commit sync does not overwrite a newer local profileWriteVersion published while tx ran.
    dbProfile = {
      ...dbProfile,
      name: "Older Tx Profile Name",
      updatedAt: "2026-01-02T12:00:00.000Z",
    };
    mutateLocalCacheDuringTx = true;
    await registryService.updateDriverServiceBuckets(driverId, {
      supportedServiceBuckets: ["business_dispatch"],
    });
    expect(profileService.findProfileForDriver(driverId)?.name).toBe(
      "Newer Local Name",
    );
  });

  it("persists declared licensesValid separately from expiry derivation and never auto-clears explicit false on renewal", async () => {
    const driverId = "drv-r15-declared-license-001";
    let dbDriver = {
      driverId,
      name: "R15 License Driver",
      supportedServiceBuckets: ["standard_taxi"] as (
        | "standard_taxi"
        | "business_dispatch"
      )[],
      workState: "available" as const,
      licensesValid: true,
      licenseExpiry: "2030-12-31T00:00:00.000Z",
      professionalDriverLicenseExpiry: "2032-12-31T00:00:00.000Z",
      taxiDriverRegistrationExpiry: "2032-12-31T00:00:00.000Z",
      lifecycleStatus: "active" as const,
      eligibilityBlockedReasons: [] as string[],
      dispatchEligible: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      activatedAt: "2026-01-01T00:00:00.000Z",
      suspendedAt: null,
      retiredAt: null,
      profileUpdatedAt: null,
      deviceBindings: [] as [],
    };
    const makeService = async () => {
      const audit = new AuditNotificationService();
      const repo = {
        isEnabled: () => true,
        hasDriverMasterWriteTransactionSupport: () => true,
        withDriverMasterWriteTransaction: async <T>(
          work: (client: object) => Promise<T>,
        ) => work({}),
        lockDriver: async (id: string) =>
          id === driverId ? structuredClone(dbDriver) : null,
        saveDriverMasterWithExecutor: async (rec: typeof dbDriver) => {
          dbDriver = structuredClone(rec);
        },
        loadState: async () => ({
          vehicles: [],
          drivers: [structuredClone(dbDriver)],
          supplyPairs: [],
          contracts: [],
          policies: [],
          exclusivities: [],
          disclosureProfiles: [],
          driverCredentials: [],
        }),
        reportPersistenceFailure: vi.fn(),
      };
      const svc = new RegulatoryRegistryService(
        new OpsDispatchEventsService(new EventEmitter() as never),
        audit,
        new DriverProfileService(audit),
        repo as never,
      );
      await svc.onModuleInit();
      return svc;
    };

    const instA = await makeService();
    const instB = await makeService();

    // 1) Expiry sets derived licensesValid=false while persisting declared true; renewal from another instance restores validity.
    const expiredRes = await instA.updateDriverLicenses(driverId, {
      licenseExpiry: "2000-01-01T00:00:00.000Z",
    });
    expect(expiredRes.licensesValid).toBe(false);
    expect(expiredRes.dispatchEligible).toBe(false);
    expect(dbDriver.licensesValid).toBe(true);

    await instB.updateDriverServiceBuckets(driverId, {
      supportedServiceBuckets: ["business_dispatch"],
    });
    expect(dbDriver.licensesValid).toBe(true);

    const renewedRes = await instA.updateDriverLicenses(driverId, {
      licenseExpiry: "2031-12-31T00:00:00.000Z",
    });
    expect(renewedRes.licensesValid).toBe(true);
    expect(renewedRes.dispatchEligible).toBe(true);
    expect(dbDriver.licensesValid).toBe(true);

    // 2) Same-millisecond explicit licensesValid=false survives date-only renewal on another instance.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2031-01-01T12:00:00.000Z"));
      await instA.updateDriverServiceBuckets(driverId, {
        supportedServiceBuckets: ["standard_taxi"],
      });
      await instB.updateDriverLicenses(driverId, { licensesValid: false });
      expect(dbDriver.licensesValid).toBe(false);
      vi.advanceTimersByTime(5_000);
      const stillInvalid = await instA.updateDriverLicenses(driverId, {
        licenseExpiry: "2032-12-31T00:00:00.000Z",
      });
      expect(stillInvalid.licensesValid).toBe(false);
      expect(stillInvalid.dispatchEligible).toBe(false);
      expect(stillInvalid.eligibilityBlockedReasons).toContain(
        "licenses_invalid",
      );
      expect(dbDriver.licensesValid).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes committed profile post-lock on the approval executor during profile_correction renewal and syncs cache only after commit", async () => {
    const driverId = "drv-r16-renewal-profile-001";
    const events: string[] = [];
    const approvalExecutor = {
      query: vi.fn(async () => ({ rows: [] })),
    };
    const dbDriver = {
      driverId,
      name: "R16 Renewal Driver",
      supportedServiceBuckets: ["standard_taxi"] as (
        | "standard_taxi"
        | "business_dispatch"
      )[],
      workState: "available" as const,
      licensesValid: true,
      licenseExpiry: "2031-12-31T00:00:00.000Z",
      professionalDriverLicenseExpiry: "2030-12-31",
      taxiDriverRegistrationExpiry: "2030-12-31",
      lifecycleStatus: "active" as const,
      eligibilityBlockedReasons: [] as string[],
      dispatchEligible: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      activatedAt: "2026-01-01T00:00:00.000Z",
      suspendedAt: null,
      retiredAt: null,
      profileUpdatedAt: "2026-01-01T00:00:00.000Z",
      deviceBindings: [
        {
          bindingId: "bind-d0",
          deviceId: "dev-0",
          deviceLabel: "Device 0",
          status: "active" as const,
          issuedAt: "2026-01-01T00:00:00.000Z",
          refreshedAt: "2026-01-01T00:00:00.000Z",
          revokedAt: null,
        },
      ],
    };
    let dbProfile: DriverProfileRecord = {
      driverId,
      name: "QA Confirmed",
      driverSurname: "陳",
      phone: "test-02",
      email: null,
      photoUrl: null,
      emergencyContact: null,
      bankAccount: null,
      deviceBindings: structuredClone(dbDriver.deviceBindings),
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const profileRepo = {
      isEnabled: () => true,
      loadAll: async () => [structuredClone(dbProfile)],
      findByDriverId: vi.fn(async (id: string, executor?: unknown) => {
        events.push(
          executor === approvalExecutor ? "profile:txExecutor" : "profile:pool",
        );
        return id === driverId ? structuredClone(dbProfile) : null;
      }),
      upsertWithPrevious: vi.fn(async (rec: DriverProfileRecord) => {
        const previous = structuredClone(dbProfile);
        dbProfile = structuredClone(rec);
        return { previous, record: structuredClone(dbProfile) };
      }),
      reportPersistenceFailure: vi.fn(),
    };
    const audit = new AuditNotificationService();
    const profileService = new DriverProfileService(
      audit,
      profileRepo as never,
    );
    await profileService.onModuleInit();

    const registryRepo = {
      isEnabled: () => true,
      lockDriverForApproval: vi.fn(async (id: string, executor?: unknown) => {
        events.push(
          executor === approvalExecutor ? "lockDriver:txExecutor" : "lockDriver:other",
        );
        return id === driverId ? structuredClone(dbDriver) : null;
      }),
      findDriverPublicRegistrationCredential: vi.fn(async () => null),
      persistChangesWithExecutor: vi.fn(async (executor?: unknown) => {
        events.push(
          executor === approvalExecutor ? "persist:txExecutor" : "persist:other",
        );
      }),
      supersedeActiveExpiryEventsForEntity: vi.fn(async () => 0),
      findActiveExpiryEventsForEntity: vi.fn(async () => []),
      loadState: async () => ({
        vehicles: [],
        drivers: [structuredClone(dbDriver)],
        supplyPairs: [],
        contracts: [],
        policies: [],
        exclusivities: [],
        disclosureProfiles: [],
        driverCredentials: [],
      }),
      reportPersistenceFailure: vi.fn(),
    };
    const registryService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      audit,
      profileService,
      registryRepo as never,
    );
    await registryService.onModuleInit();

    // Another instance rebound the driver to D1 after this instance warmed up on D0.
    dbProfile = {
      ...dbProfile,
      updatedAt: "2026-01-02T00:00:00.000Z",
      deviceBindings: [
        {
          ...dbProfile.deviceBindings[0]!,
          status: "revoked",
          refreshedAt: "2026-01-02T00:00:00.000Z",
          revokedAt: "2026-01-02T00:00:00.000Z",
        },
        {
          bindingId: "bind-d1",
          deviceId: "dev-1",
          deviceLabel: "Device 1",
          status: "active",
          issuedAt: "2026-01-02T00:00:00.000Z",
          refreshedAt: "2026-01-02T00:00:00.000Z",
          revokedAt: null,
        },
      ],
    };

    const prepareSpy = vi.spyOn(profileService, "prepareProfileAuthority");
    const approvedAt = "2026-01-03T00:00:00.000Z";
    const result = await registryService.provisionFromSubmission(
      approvalExecutor,
      {
        submission: {
          submissionId: "sub-r16-renewal-1",
          fleetPartnerId: "fleet-r16",
          submissionType: "profile_correction",
          status: "in_review",
          revisionNo: 2,
          subjectDriverId: driverId,
          subjectVehicleId: null,
          canonicalDriverId: driverId,
          canonicalVehicleId: null,
          canonicalContractId: null,
          canonicalPolicyId: null,
          submittedBy: "fleet-mgr-1",
          submittedAt: approvedAt,
          reviewStartedBy: "reviewer-1",
          reviewStartedAt: approvedAt,
          reviewedBy: null,
          reviewedAt: null,
          reviewReasonCode: null,
          reviewComment: null,
          createdAt: approvedAt,
          updatedAt: approvedAt,
        },
        driverDraft: {
          professionalDriverLicenseExpiry: "2032-06-30",
          taxiDriverRegistrationExpiry: "2032-06-30",
        } as never,
        vehicleDraft: null,
        documents: [],
        approvedAt,
        reviewerId: "reviewer-1",
      },
    );

    expect(prepareSpy).not.toHaveBeenCalled();
    expect(events).toEqual([
      "lockDriver:txExecutor",
      "profile:txExecutor",
      "persist:txExecutor",
    ]);
    const stagedDriver = result.stagedChanges?.drivers?.[0];
    expect(stagedDriver?.profileUpdatedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(stagedDriver?.deviceBindings).toHaveLength(2);
    expect(
      stagedDriver?.deviceBindings.find((b) => b.bindingId === "bind-d0")
        ?.status,
    ).toBe("revoked");
    expect(
      stagedDriver?.deviceBindings.find((b) => b.bindingId === "bind-d1")
        ?.status,
    ).toBe("active");

    // Rollback isolation: before publishCommittedProvisioning runs, cache & listDrivers stay on D0.
    expect(profileService.findProfileForDriver(driverId)?.deviceBindings).toHaveLength(1);
    expect(
      registryService.listDrivers().find((d) => d.driverId === driverId)
        ?.deviceBindings,
    ).toHaveLength(1);

    // After commit, publishCommittedProvisioning syncs the committed profile into cache.
    await registryService.publishCommittedProvisioning(result);
    expect(profileService.findProfileForDriver(driverId)?.deviceBindings).toHaveLength(2);
    const listedAfterCommit = registryService
      .listDrivers()
      .find((d) => d.driverId === driverId);
    expect(listedAfterCommit?.profileUpdatedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(listedAfterCommit?.deviceBindings).toHaveLength(2);

    // Newer local profileWriteVersion published before commit sync must not be overwritten.
    events.length = 0;
    const secondResult = await registryService.provisionFromSubmission(
      approvalExecutor,
      {
        submission: {
          submissionId: "sub-r16-renewal-2",
          fleetPartnerId: "fleet-r16",
          submissionType: "profile_correction",
          status: "in_review",
          revisionNo: 2,
          subjectDriverId: driverId,
          subjectVehicleId: null,
          canonicalDriverId: driverId,
          canonicalVehicleId: null,
          canonicalContractId: null,
          canonicalPolicyId: null,
          submittedBy: "fleet-mgr-1",
          submittedAt: approvedAt,
          reviewStartedBy: "reviewer-1",
          reviewStartedAt: approvedAt,
          reviewedBy: null,
          reviewedAt: null,
          reviewReasonCode: null,
          reviewComment: null,
          createdAt: approvedAt,
          updatedAt: approvedAt,
        },
        driverDraft: {
          professionalDriverLicenseExpiry: "2033-06-30",
          taxiDriverRegistrationExpiry: "2033-06-30",
        } as never,
        vehicleDraft: null,
        documents: [],
        approvedAt: "2026-01-04T00:00:00.000Z",
        reviewerId: "reviewer-1",
      },
    );
    await profileService.updateProfile(driverId, { name: "Newer Local Name" });
    await registryService.publishCommittedProvisioning(secondResult);
    expect(profileService.findProfileForDriver(driverId)?.name).toBe(
      "Newer Local Name",
    );
  });

  it("supports RegulatoryRegistryRepository stubs without a read executor while still propagating real DB read errors", async () => {
    const driverId = "drv-demo-001";
    const audit = new AuditNotificationService();
    const stubRepo = new RegulatoryRegistryRepository(undefined);
    vi.spyOn(stubRepo, "isEnabled").mockReturnValue(true);
    const persistSpy = vi
      .spyOn(stubRepo, "persistChanges")
      .mockResolvedValue();
    const stubService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      audit,
      new DriverProfileService(audit),
      stubRepo,
    );

    const updatedBuckets = await stubService.updateDriverServiceBuckets(
      driverId,
      { supportedServiceBuckets: ["standard_taxi", "business_dispatch"] },
    );
    expect(updatedBuckets.supportedServiceBuckets).toEqual([
      "standard_taxi",
      "business_dispatch",
    ]);
    const updatedLifecycle = await stubService.updateDriverLifecycle(driverId, {
      lifecycleStatus: "active",
    });
    expect(updatedLifecycle.lifecycleStatus).toBe("active");
    const updatedLicenses = await stubService.updateDriverLicenses(driverId, {
      licenseExpiry: "2033-12-31T00:00:00.000Z",
    });
    expect(updatedLicenses.licenseExpiry).toBe("2033-12-31T00:00:00.000Z");
    expect(persistSpy).toHaveBeenCalledTimes(3);

    // An explicit spy on findCommittedDriver must still run and propagate errors.
    vi.spyOn(stubRepo, "findCommittedDriver").mockRejectedValueOnce(
      new Error("spied-read-error"),
    );
    await expect(
      stubService.updateDriverServiceBuckets(driverId, {
        supportedServiceBuckets: ["standard_taxi"],
      }),
    ).rejects.toThrow("spied-read-error");

    // A repository backed by a real query executor must never fall back to cache on DB failure.
    const realRepo = new RegulatoryRegistryRepository({
      isEnabled: () => true,
      query: vi.fn().mockRejectedValue(new Error("db-read-down")),
    } as never);
    const realService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      audit,
      new DriverProfileService(audit),
      realRepo,
    );
    await expect(
      realService.updateDriverServiceBuckets(driverId, {
        supportedServiceBuckets: ["business_dispatch"],
      }),
    ).rejects.toThrow("db-read-down");
  });
});
