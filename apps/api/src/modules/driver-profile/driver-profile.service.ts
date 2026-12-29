import { Injectable, OnModuleInit, Optional } from "@nestjs/common";
import type { PoolClient } from "pg";

import type {
  AuditLogRecord,
  CreateDriverProfileCommand,
  DriverDeviceBindingSummary,
  DriverProfileBankAccount,
  DriverProfileEmergencyContact,
  DriverProfileRecord,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import { normalizeDriverId } from "../../common/auth";
import {
  maskEmail,
  maskName,
  maskPhone,
} from "../../common/sensitive-data-policy";
import type { DatabaseService } from "../../common/db";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import {
  DriverProfileRepository,
  type DriverProfileQueryExecutor,
  type DriverProfileUpdatePatch,
} from "./driver-profile.repository";

const DEMO_DRIVER_ALIASES: Record<string, string> = {
  "demo-driver": "drv-demo-001",
  "driver-demo-001": "drv-demo-001",
};

const DRIVER_PROFILE_SEED: DriverProfileRecord[] = [
  {
    driverId: "drv-demo-001",
    name: "Driver Demo One",
    phone: "+886-912-000-001",
    email: "driver.one@example.com",
    photoUrl: null,
    emergencyContact: {
      name: "Demo Contact One",
      phone: "+886-912-100-001",
      relationship: "spouse",
    },
    bankAccount: {
      bankName: "Demo Bank",
      accountName: "Driver Demo One",
      accountNumberMasked: "****0001",
    },
    deviceBindings: [],
    updatedAt: "2026-04-17T00:00:00.000Z",
  },
  {
    driverId: "drv-demo-002",
    name: "Driver Demo Two",
    phone: "+886-912-000-002",
    email: "driver.two@example.com",
    photoUrl: null,
    emergencyContact: null,
    bankAccount: null,
    deviceBindings: [],
    updatedAt: "2026-04-17T00:00:00.000Z",
  },
  {
    driverId: "drv-demo-003",
    name: "Driver Demo Three",
    phone: null,
    email: null,
    photoUrl: null,
    emergencyContact: null,
    bankAccount: null,
    deviceBindings: [],
    updatedAt: "2026-04-17T00:00:00.000Z",
  },
];

function cloneEmergencyContact(
  contact: DriverProfileEmergencyContact | null,
): DriverProfileEmergencyContact | null {
  return contact ? { ...contact } : null;
}

function cloneBankAccount(
  bankAccount: DriverProfileBankAccount | null,
): DriverProfileBankAccount | null {
  return bankAccount ? { ...bankAccount } : null;
}

function cloneDeviceBindings(
  deviceBindings: readonly DriverDeviceBindingSummary[],
): DriverDeviceBindingSummary[] {
  return deviceBindings.map((binding) => ({ ...binding }));
}

type DeviceBindingAuditActor = Pick<
  AuditLogRecord,
  "actorId" | "actorType" | "tenantId"
>;

export type UpsertAdminProfileOptions = {
  runInTransaction?: <T>(work: () => Promise<T>) => Promise<T>;
  beforeWrite?: () => Promise<void>;
  afterWrite?: (profile: DriverProfileRecord) => Promise<void>;
};

@Injectable()
export class DriverProfileService implements OnModuleInit {
  private readonly seedProfiles = new Map(
    DRIVER_PROFILE_SEED.map((profile) => [
      profile.driverId,
      this.clone(profile),
    ]),
  );

  private readonly profiles = new Map<string, DriverProfileRecord>();

  // Per-ambient-transaction profile cache so uncommitted transactional reads
  // and device-binding mutations stay isolated from shared cache and concurrent
  // out-of-transaction GET refreshes.
  private readonly txProfiles = new WeakMap<
    object,
    Map<string, DriverProfileRecord | null>
  >();

  // Counts synchronous device-binding mutations per driver within each active
  // ambient transaction.
  private readonly txDeviceBindingWriteVersions = new WeakMap<
    object,
    Map<string, number>
  >();

  // Whole-record writes share one local order per driver, including inherited
  // device writers. Rejected saves must not poison later attempts.
  private readonly profileWrites = new Map<string, Promise<void>>();

  // Counts synchronous shared-cache (non-tx) device-binding mutations per driver
  // so saveProfile's local publish distinguishes binding writes from read refreshes.
  private readonly deviceBindingWriteVersions = new Map<string, number>();

  // Monotonic sequence across both transactional and non-transactional device
  // binding writes so persistedDeviceBindingVersions can compare them safely.
  private readonly deviceBindingOperationSeq = new Map<string, number>();

  // Highest device-binding operation sequence already dispatched/committed to
  // storage per driver so a delayed queued persist cannot revert a newer write.
  private readonly persistedDeviceBindingVersions = new Map<string, number>();

  // Counts authoritative DB-backed profile writes published locally per driver
  // so an in-flight read refresh cannot overwrite a newer committed local state.
  // Synchronous device-binding mutations do not bump this counter.
  private readonly profileWriteVersions = new Map<string, number>();

  constructor(
    private readonly auditNotificationService: AuditNotificationService,
    @Optional() private readonly repository?: DriverProfileRepository,
  ) {}

  async onModuleInit() {
    if (!this.repository) return;

    try {
      const data = await this.repository.loadAll();
      for (const profile of data) {
        this.profiles.set(profile.driverId, this.clone(profile));
        this.bumpProfileWriteVersion(profile.driverId);
      }
    } catch (error) {
      this.repository.reportPersistenceFailure(error, "module init");
    }
  }

  async readProfile(actorId?: string | null) {
    const driverId = this.resolveDriverId(actorId);
    const { loaded, persisted } = await this.refreshProfileAuthority(driverId);
    if (loaded && persisted) {
      return this.clone(persisted);
    }
    return this.getProfile(driverId);
  }

  getProfile(actorId?: string | null) {
    return this.clone(this.resolveBaseProfile(actorId));
  }

  getProfileForDriver(driverId: string) {
    const normalizedDriverId = driverId.trim();
    this.assertDriverId(normalizedDriverId);
    return this.clone(this.resolveBaseProfile(normalizedDriverId));
  }

  findProfileForDriver(driverId: string) {
    const normalizedDriverId = driverId.trim();
    this.assertDriverId(normalizedDriverId);
    const txToken = this.getActiveTransactionToken();
    const txMap = txToken ? this.txProfiles.get(txToken) : undefined;
    if (txMap?.has(normalizedDriverId)) {
      const txExisting = txMap.get(normalizedDriverId);
      const resolved = txExisting ?? this.seedProfiles.get(normalizedDriverId);
      return resolved ? this.clone(resolved) : null;
    }
    const existing =
      this.profiles.get(normalizedDriverId) ??
      this.seedProfiles.get(normalizedDriverId);
    return existing ? this.clone(existing) : null;
  }

  hasPersistedProfileAuthority(): boolean {
    return Boolean(this.repository?.isEnabled());
  }

  async prepareProfileAuthority(driverId: string) {
    if (!this.hasPersistedProfileAuthority()) {
      return;
    }
    await this.refreshProfileAuthority(driverId);
  }

  /**
   * Re-reads the committed driver profile using the caller's transactional
   * executor without awaiting `profileWrites` or checking out a second pool
   * connection (safe while holding a row lock, including on max=1 pools).
   * Keeps transactional reads isolated from the shared process cache.
   */
  async refreshProfileAuthorityInTransaction(
    driverId: string,
    executor?:
      | PoolClient
      | Pick<DatabaseService, "query">
      | DriverProfileQueryExecutor,
  ): Promise<{
    loaded: boolean;
    persisted: DriverProfileRecord | null;
    profile: DriverProfileRecord | null;
  }> {
    const normalizedDriverId = driverId.trim();
    if (!this.repository?.isEnabled()) {
      return {
        loaded: false,
        persisted: null,
        profile: this.findProfileForDriver(normalizedDriverId),
      };
    }
    const queryExecutor =
      executor && typeof executor.query === "function" ? executor : undefined;
    // Key tx isolation only on the ambient ALS transaction token, never on a
    // raw pooled PoolClient that can be reused across unrelated transactions.
    const txToken = this.getActiveTransactionToken();
    const deviceBindingVersionBeforeRead = txToken
      ? this.getTxDeviceBindingWriteVersion(txToken, normalizedDriverId)
      : this.getDeviceBindingWriteVersion(normalizedDriverId);
    const persisted = await this.repository.findByDriverId(
      normalizedDriverId,
      queryExecutor,
    );
    if (txToken) {
      this.publishReadProfileToTxCache(
        txToken,
        normalizedDriverId,
        persisted,
        deviceBindingVersionBeforeRead,
      );
      const txResolved =
        this.txProfiles.get(txToken)?.get(normalizedDriverId) ??
        this.seedProfiles.get(normalizedDriverId) ??
        null;
      return {
        loaded: true,
        persisted,
        profile: txResolved ? this.clone(txResolved) : null,
      };
    }
    const resolved = persisted ?? this.seedProfiles.get(normalizedDriverId) ?? null;
    return {
      loaded: true,
      persisted,
      profile: resolved ? this.clone(resolved) : null,
    };
  }

  captureProfileCacheVersions(driverId: string): {
    profileWriteVersion: number;
    deviceBindingWriteVersion: number;
  } {
    const normalizedDriverId = driverId.trim();
    return {
      profileWriteVersion: this.getProfileWriteVersion(normalizedDriverId),
      deviceBindingWriteVersion:
        this.getDeviceBindingWriteVersion(normalizedDriverId),
    };
  }

  syncCommittedProfileToCache(
    driverId: string,
    persisted: DriverProfileRecord | null,
    versionsBeforeRead: {
      profileWriteVersion: number;
      deviceBindingWriteVersion: number;
    },
  ): void {
    if (
      this.getActiveTransactionToken() ||
      this.repository?.hasActiveTransaction?.()
    ) {
      return;
    }
    this.publishReadProfileToCache(
      driverId.trim(),
      persisted,
      versionsBeforeRead.profileWriteVersion,
      versionsBeforeRead.deviceBindingWriteVersion,
    );
  }

  async prepareAllProfilesAuthority(): Promise<void> {
    if (
      !this.repository?.isEnabled() ||
      typeof this.repository.loadAll !== "function"
    ) {
      return;
    }
    if (
      this.getActiveTransactionToken() ||
      this.repository.hasActiveTransaction?.()
    ) {
      return;
    }
    const pendingWrites = Array.from(this.profileWrites.values());
    if (pendingWrites.length > 0) {
      await Promise.all(pendingWrites);
    }
    const profileVersionsBeforeRead = new Map(this.profileWriteVersions);
    const deviceVersionsBeforeRead = new Map(this.deviceBindingWriteVersions);
    const cachedDriverIdsBeforeRead = Array.from(this.profiles.keys());
    const rows = await this.repository.loadAll();
    const loadedIds = new Set<string>();
    for (const profile of rows) {
      loadedIds.add(profile.driverId);
      this.publishReadProfileToCache(
        profile.driverId,
        profile,
        profileVersionsBeforeRead.get(profile.driverId) ?? 0,
        deviceVersionsBeforeRead.get(profile.driverId) ?? 0,
      );
    }
    for (const driverId of cachedDriverIdsBeforeRead) {
      if (loadedIds.has(driverId)) {
        continue;
      }
      this.publishReadProfileToCache(
        driverId,
        null,
        profileVersionsBeforeRead.get(driverId) ?? 0,
        deviceVersionsBeforeRead.get(driverId) ?? 0,
      );
    }
  }

  private async refreshProfileAuthority(
    driverId: string,
  ): Promise<{ loaded: boolean; persisted: DriverProfileRecord | null }> {
    if (!this.repository?.isEnabled()) {
      return { loaded: false, persisted: null };
    }
    const txToken = this.getActiveTransactionToken();
    if (!txToken && !this.repository.hasActiveTransaction?.()) {
      await this.profileWrites.get(driverId);
    }
    const profileWriteVersionBeforeRead =
      this.getProfileWriteVersion(driverId);
    const deviceBindingVersionBeforeRead = txToken
      ? this.getTxDeviceBindingWriteVersion(txToken, driverId)
      : this.getDeviceBindingWriteVersion(driverId);
    const profile = await this.repository.findByDriverId(driverId);
    if (txToken) {
      this.publishReadProfileToTxCache(
        txToken,
        driverId,
        profile,
        deviceBindingVersionBeforeRead,
      );
    } else {
      this.publishReadProfileToCache(
        driverId,
        profile,
        profileWriteVersionBeforeRead,
        deviceBindingVersionBeforeRead,
      );
    }
    return { loaded: true, persisted: profile };
  }

  private publishReadProfileToTxCache(
    txToken: object,
    driverId: string,
    profile: DriverProfileRecord | null,
    txDeviceBindingVersionBeforeRead: number,
  ): void {
    const txMap = this.getOrCreateTxProfileMap(txToken);
    if (
      this.getTxDeviceBindingWriteVersion(txToken, driverId) !==
      txDeviceBindingVersionBeforeRead
    ) {
      const txLatest = txMap.get(driverId);
      if (profile && txLatest) {
        txMap.set(
          driverId,
          this.clone({
            ...profile,
            deviceBindings: cloneDeviceBindings(txLatest.deviceBindings),
            updatedAt: txLatest.updatedAt,
          }),
        );
      } else if (profile) {
        txMap.set(driverId, this.clone(profile));
      }
      return;
    }
    txMap.set(driverId, profile ? this.clone(profile) : null);
  }

  private publishReadProfileToCache(
    driverId: string,
    profile: DriverProfileRecord | null,
    profileWriteVersionBeforeRead: number,
    deviceBindingVersionBeforeRead: number,
  ): void {
    if (
      this.getProfileWriteVersion(driverId) !== profileWriteVersionBeforeRead
    ) {
      return;
    }
    if (
      this.getDeviceBindingWriteVersion(driverId) !==
      deviceBindingVersionBeforeRead
    ) {
      const latest = this.profiles.get(driverId);
      if (profile && latest) {
        this.profiles.set(
          driverId,
          this.clone({
            ...profile,
            deviceBindings: cloneDeviceBindings(latest.deviceBindings),
            updatedAt: latest.updatedAt,
          }),
        );
      } else if (profile) {
        this.profiles.set(driverId, this.clone(profile));
      }
      return;
    }
    this.profiles.delete(driverId);
    if (profile) this.profiles.set(driverId, this.clone(profile));
  }

  async createProfile(
    actorId: string | null | undefined,
    command: CreateDriverProfileCommand,
    requestId?: string,
  ) {
    const driverId = this.resolveDriverId(actorId);
    return this.enqueueProfileWrite(driverId, async () => {
      if (this.profileExists(driverId)) {
        throw new ApiRequestError(
          409,
          "DRIVER_PROFILE_EXISTS",
          "Driver profile already exists for this driver.",
          { driverId },
        );
      }

      const base = this.resolveBaseProfile(driverId);
      const created: DriverProfileRecord = {
        ...base,
        name: this.normalizeRequiredText("name", command.name),
        ...this.normalizeExplicitSurname(command),
        phone: this.normalizeOptionalText(command.phone) ?? null,
        email: this.normalizeOptionalText(command.email) ?? null,
        photoUrl: this.normalizeOptionalText(command.photoUrl) ?? null,
        emergencyContact:
          this.normalizeEmergencyContact(command.emergencyContact) ?? null,
        bankAccount: this.normalizeBankAccount(command.bankAccount) ?? null,
        updatedAt: new Date().toISOString(),
      };

      const { saved } = await this.saveProfile(
        created,
        "create_profile",
        undefined,
        {
          createOnly: true,
        },
      );
      this.recordAudit(
        {
          actorId: driverId,
          actorType: "system",
          tenantId: null,
          moduleName: "driver-profile",
          actionName: "create_driver_profile",
          resourceType: "driver_profile",
          resourceId: driverId,
          newValuesSummary: this.buildAuditSummary(saved),
        },
        requestId,
      );

      return this.clone(saved);
    });
  }

  async updateProfile(
    actorId: string | null | undefined,
    command: DriverProfileUpdatePatch,
    requestId?: string,
  ) {
    const driverId = this.resolveDriverId(actorId);
    return this.enqueueProfileWrite(driverId, async () => {
      const emergencyPatch = this.normalizeEmergencyContactPatch(
        command.emergencyContact,
      );
      const requiresExistingEmergencyContact =
        emergencyPatch !== undefined &&
        emergencyPatch !== null &&
        (emergencyPatch.name === undefined ||
          emergencyPatch.phone === undefined);
      let current = this.resolveBaseProfile(driverId);
      if (
        requiresExistingEmergencyContact &&
        !current.emergencyContact &&
        this.repository?.isEnabled()
      ) {
        const stored = await this.repository.findByDriverId(driverId);
        if (stored) {
          current = stored;
        }
      }
      if (requiresExistingEmergencyContact && !current.emergencyContact) {
        const missingField =
          emergencyPatch.name === undefined
            ? "emergencyContact.name"
            : "emergencyContact.phone";
        throw new ApiRequestError(
          400,
          "INVALID_DRIVER_PROFILE",
          `${missingField} is required for driver profile.`,
          { field: missingField },
        );
      }
      const omittedRelationshipWithFullNameAndPhone =
        emergencyPatch !== undefined &&
        emergencyPatch !== null &&
        !requiresExistingEmergencyContact &&
        emergencyPatch.relationship === undefined;
      if (
        omittedRelationshipWithFullNameAndPhone &&
        current.emergencyContact?.relationship != null &&
        this.repository?.isEnabled()
      ) {
        const stored = await this.repository.findByDriverId(driverId);
        if (stored) {
          current = stored;
        }
      }
      const nextEmergencyContact =
        emergencyPatch === undefined
          ? undefined
          : emergencyPatch === null
            ? null
            : {
                name: emergencyPatch.name ?? current.emergencyContact!.name,
                phone: emergencyPatch.phone ?? current.emergencyContact!.phone,
                relationship:
                  emergencyPatch.relationship !== undefined
                    ? emergencyPatch.relationship
                    : (current.emergencyContact?.relationship ?? null),
              };
      const updated: DriverProfileRecord = {
        ...current,
        ...this.normalizeExplicitSurname(command),
        ...(command.name !== undefined && {
          name: this.normalizeRequiredText("name", command.name),
        }),
        ...(command.phone !== undefined && {
          phone: this.normalizeOptionalText(command.phone) ?? null,
        }),
        ...(command.email !== undefined && {
          email: this.normalizeOptionalText(command.email) ?? null,
        }),
        ...(command.photoUrl !== undefined && {
          photoUrl: this.normalizeOptionalText(command.photoUrl) ?? null,
        }),
        ...(nextEmergencyContact !== undefined && {
          emergencyContact: nextEmergencyContact,
        }),
        ...(command.bankAccount !== undefined && {
          bankAccount: this.normalizeBankAccount(command.bankAccount) ?? null,
        }),
        updatedAt: new Date().toISOString(),
      };
      const normalizedPatch: DriverProfileUpdatePatch =
        emergencyPatch !== undefined
          ? { ...command, emergencyContact: emergencyPatch }
          : command;

      const { previous, saved } = await this.saveProfile(
        updated,
        "update_profile",
        normalizedPatch,
      );
      this.recordAudit(
        {
          actorId: driverId,
          actorType: "system",
          tenantId: null,
          moduleName: "driver-profile",
          actionName: "update_driver_profile",
          resourceType: "driver_profile",
          resourceId: driverId,
          oldValuesSummary: this.buildAuditSummary(previous ?? current),
          newValuesSummary: this.buildAuditSummary(saved),
        },
        requestId,
      );

      return this.clone(saved);
    });
  }

  async upsertAdminProfile(
    driverId: string,
    command: CreateDriverProfileCommand,
    requestId?: string,
    options?: UpsertAdminProfileOptions,
  ) {
    const normalizedDriverId = driverId.trim();
    this.assertDriverId(normalizedDriverId);
    const storageDriverId = this.resolveDriverId(normalizedDriverId);
    return this.enqueueProfileWrite(storageDriverId, async () => {
      const hadExistingProfile = this.profileExists(normalizedDriverId);
      const current = this.resolveBaseProfile(normalizedDriverId);
      const normalizedName = this.normalizeRequiredText("name", command.name);
      const explicitSurname = this.normalizeExplicitSurname(command);
      const normalizedPhone =
        command.phone !== undefined
          ? (this.normalizeOptionalText(command.phone) ?? null)
          : undefined;
      const normalizedEmail =
        command.email !== undefined
          ? (this.normalizeOptionalText(command.email) ?? null)
          : undefined;
      const normalizedPhotoUrl =
        command.photoUrl !== undefined
          ? (this.normalizeOptionalText(command.photoUrl) ?? null)
          : undefined;
      const normalizedEmergencyContact =
        command.emergencyContact !== undefined
          ? (this.normalizeEmergencyContact(command.emergencyContact) ?? null)
          : undefined;
      const normalizedBankAccount =
        command.bankAccount !== undefined
          ? (this.normalizeBankAccount(command.bankAccount) ?? null)
          : undefined;

      const updated: DriverProfileRecord = {
        ...current,
        name: normalizedName,
        ...explicitSurname,
        ...(normalizedPhone !== undefined && { phone: normalizedPhone }),
        ...(normalizedEmail !== undefined && { email: normalizedEmail }),
        ...(normalizedPhotoUrl !== undefined && {
          photoUrl: normalizedPhotoUrl,
        }),
        ...(normalizedEmergencyContact !== undefined && {
          emergencyContact: normalizedEmergencyContact,
        }),
        ...(normalizedBankAccount !== undefined && {
          bankAccount: normalizedBankAccount,
        }),
        updatedAt: new Date().toISOString(),
      };

      if (!this.repository?.isEnabled()) {
        throw new ApiRequestError(
          503,
          "DRIVER_PROFILE_STORAGE_UNAVAILABLE",
          "Driver profile storage is unavailable.",
        );
      }

      const adminPatch: DriverProfileUpdatePatch = {
        name: normalizedName,
        ...explicitSurname,
        ...(normalizedPhone !== undefined && { phone: normalizedPhone }),
        ...(normalizedEmail !== undefined && { email: normalizedEmail }),
        ...(normalizedPhotoUrl !== undefined && {
          photoUrl: normalizedPhotoUrl,
        }),
        ...(normalizedEmergencyContact !== undefined && {
          emergencyContact: normalizedEmergencyContact,
        }),
        ...(normalizedBankAccount !== undefined && {
          bankAccount: normalizedBankAccount,
        }),
      };

      const run = async () => {
        if (options?.beforeWrite) {
          await options.beforeWrite();
        }
        const writeResult = await this.saveProfile(
          updated,
          "upsert_admin_profile",
          adminPatch,
          {
            deferLocalPublish: Boolean(
              options?.afterWrite || options?.runInTransaction,
            ),
          },
        );
        if (options?.afterWrite) {
          await options.afterWrite(this.clone(writeResult.saved));
        }
        return writeResult;
      };

      const { previous, saved, publishLocal } = options?.runInTransaction
        ? await options.runInTransaction(run)
        : await run();
      publishLocal();
      this.recordAudit(
        {
          actorId: "platform-admin",
          actorType: "platform_admin",
          tenantId: null,
          moduleName: "driver-profile",
          actionName:
            previous !== null || hadExistingProfile
              ? "update_driver_profile_admin"
              : "create_driver_profile_admin",
          resourceType: "driver_profile",
          resourceId: normalizedDriverId,
          oldValuesSummary: this.buildAuditSummary(previous ?? current),
          newValuesSummary: this.buildAuditSummary(saved),
        },
        requestId,
      );

      return this.clone(saved);
    });
  }

  recordDeviceBinding(
    driverId: string,
    binding: DriverDeviceBindingSummary,
    requestId?: string,
  ) {
    const current = this.getProfileForDriver(driverId);
    const updated: DriverProfileRecord = {
      ...current,
      deviceBindings: [
        { ...binding },
        ...current.deviceBindings.filter(
          (candidate) => candidate.bindingId !== binding.bindingId,
        ),
      ],
      updatedAt: new Date().toISOString(),
    };

    const txToken = this.getActiveTransactionToken();
    const operationSeq = this.setLocalDeviceBindingState(updated, txToken);
    this.persist(updated, "record_device_binding", txToken, operationSeq);
    this.recordAudit(
      {
        actorId: updated.driverId,
        actorType: "system",
        tenantId: null,
        moduleName: "driver-profile",
        actionName: "link_driver_device_binding",
        resourceType: "driver_device_binding",
        resourceId: binding.bindingId,
        oldValuesSummary: {
          driverId: updated.driverId,
          deviceBindingCount: current.deviceBindings.length,
        },
        newValuesSummary: {
          driverId: updated.driverId,
          deviceBindingCount: updated.deviceBindings.length,
          deviceId: binding.deviceId,
          bindingStatus: binding.status,
        },
      },
      requestId,
    );

    return this.clone(updated);
  }

  recordDeviceBindingRefresh(
    driverId: string,
    bindingId: string,
    refreshedAt: string,
  ) {
    const current = this.getProfileForDriver(driverId);
    const updated: DriverProfileRecord = {
      ...current,
      deviceBindings: current.deviceBindings.map((binding) =>
        binding.bindingId === bindingId
          ? {
              ...binding,
              refreshedAt,
            }
          : { ...binding },
      ),
      updatedAt: refreshedAt,
    };

    const txToken = this.getActiveTransactionToken();
    const operationSeq = this.setLocalDeviceBindingState(updated, txToken);
    this.persist(
      updated,
      "record_device_binding_refresh",
      txToken,
      operationSeq,
    );
  }

  recordDeviceBindingRevocation(
    driverId: string,
    bindingId: string,
    revokedAt: string,
    actor?: DeviceBindingAuditActor,
    requestId?: string,
  ) {
    const current = this.getProfileForDriver(driverId);
    const updated: DriverProfileRecord = {
      ...current,
      deviceBindings: current.deviceBindings.map((binding) =>
        binding.bindingId === bindingId
          ? {
              ...binding,
              status: "revoked",
              refreshedAt: revokedAt,
              revokedAt,
            }
          : { ...binding },
      ),
      updatedAt: revokedAt,
    };

    const txToken = this.getActiveTransactionToken();
    const operationSeq = this.setLocalDeviceBindingState(updated, txToken);
    this.persist(
      updated,
      "record_device_binding_revocation",
      txToken,
      operationSeq,
    );
    const resolvedActor: DeviceBindingAuditActor = actor ?? {
      actorId: updated.driverId,
      actorType: "system",
      tenantId: null,
    };
    this.recordAudit(
      {
        actorId: resolvedActor.actorId,
        actorType: resolvedActor.actorType,
        tenantId: resolvedActor.tenantId,
        moduleName: "driver-profile",
        actionName: "revoke_driver_device_binding",
        resourceType: "driver_device_binding",
        resourceId: bindingId,
        newValuesSummary: {
          driverId: updated.driverId,
          bindingId,
          revokedAt,
        },
      },
      requestId,
    );

    return this.clone(updated);
  }

  private resolveBaseProfile(actorId?: string | null): DriverProfileRecord {
    const driverId = this.resolveDriverId(actorId);
    return this.resolveBaseProfileForContext(
      driverId,
      this.getActiveTransactionToken(),
    );
  }

  private resolveBaseProfileForContext(
    driverId: string,
    txToken?: object,
  ): DriverProfileRecord {
    if (txToken) {
      const txMap = this.txProfiles.get(txToken);
      if (txMap?.has(driverId)) {
        const txProfile = txMap.get(driverId);
        if (txProfile) {
          return this.clone(txProfile);
        }
        const seeded = this.seedProfiles.get(driverId);
        if (seeded) {
          return this.clone(seeded);
        }
        return this.buildEmptyProfile(driverId);
      }
    }

    const existing = this.profiles.get(driverId);
    if (existing) {
      return this.clone(existing);
    }

    const seeded = this.seedProfiles.get(driverId);
    if (seeded) {
      return this.clone(seeded);
    }

    return this.buildEmptyProfile(driverId);
  }

  private profileExists(driverId: string): boolean {
    return this.profiles.has(driverId) || this.seedProfiles.has(driverId);
  }

  private resolveDriverId(actorId?: string | null): string {
    const candidate = normalizeDriverId(actorId);
    this.assertDriverId(candidate);
    return DEMO_DRIVER_ALIASES[candidate!] ?? candidate!;
  }

  private buildEmptyProfile(driverId: string): DriverProfileRecord {
    return {
      driverId,
      name: "",
      phone: null,
      email: null,
      photoUrl: null,
      emergencyContact: null,
      bankAccount: null,
      deviceBindings: [],
      updatedAt: new Date().toISOString(),
    };
  }

  private assertDriverId(driverId?: string | null) {
    if (!driverId) {
      throw new ApiRequestError(
        401,
        "DRIVER_IDENTITY_REQUIRED",
        "Driver profile routes require a bootstrap identity with a driver actorId.",
      );
    }
  }

  private normalizeRequiredText(field: string, value: unknown) {
    if (typeof value !== "string") {
      throw new ApiRequestError(
        400,
        "INVALID_DRIVER_PROFILE",
        `${field} is required for driver profile.`,
        { field },
      );
    }
    const normalized = value.trim();
    if (!normalized) {
      throw new ApiRequestError(
        400,
        "INVALID_DRIVER_PROFILE",
        `${field} is required for driver profile.`,
        { field },
      );
    }

    return normalized;
  }

  private normalizeExplicitSurname(
    command: CreateDriverProfileCommand | DriverProfileUpdatePatch,
  ): Pick<DriverProfileRecord, "driverSurname"> {
    if (!Object.prototype.hasOwnProperty.call(command, "driverSurname")) {
      return {};
    }

    if (typeof command.driverSurname !== "string") {
      throw new ApiRequestError(
        400,
        "INVALID_DRIVER_PROFILE",
        "driverSurname must be nonempty text for driver profile.",
        { field: "driverSurname" },
      );
    }

    return {
      driverSurname: this.normalizeRequiredText(
        "driverSurname",
        command.driverSurname,
      ),
    };
  }

  private normalizeOptionalText(value: string | null | undefined) {
    if (value === undefined) {
      return undefined;
    }
    if (value === null) {
      return null;
    }

    const normalized = value.trim();
    return normalized ? normalized : null;
  }

  private normalizeEmergencyContactPatch(
    contact: Partial<DriverProfileEmergencyContact> | null | undefined,
  ): Partial<DriverProfileEmergencyContact> | null | undefined {
    if (contact === undefined) {
      return undefined;
    }
    if (contact === null) {
      return null;
    }
    if (typeof contact !== "object" || Array.isArray(contact)) {
      throw new ApiRequestError(
        400,
        "INVALID_DRIVER_PROFILE",
        "emergencyContact must be an object or null.",
        { field: "emergencyContact" },
      );
    }

    const patch: Partial<DriverProfileEmergencyContact> = {};
    if (contact.name !== undefined) {
      patch.name = this.normalizeRequiredText(
        "emergencyContact.name",
        contact.name,
      );
    }
    if (contact.phone !== undefined) {
      patch.phone = this.normalizeRequiredText(
        "emergencyContact.phone",
        contact.phone,
      );
    }
    if (contact.relationship !== undefined) {
      patch.relationship =
        this.normalizeOptionalText(contact.relationship) ?? null;
    }
    if (
      patch.name === undefined &&
      patch.phone === undefined &&
      patch.relationship === undefined
    ) {
      throw new ApiRequestError(
        400,
        "INVALID_DRIVER_PROFILE",
        "emergencyContact.name is required for driver profile.",
        { field: "emergencyContact.name" },
      );
    }
    return patch;
  }

  private normalizeEmergencyContact(
    contact: DriverProfileEmergencyContact | null | undefined,
  ) {
    if (contact === undefined) {
      return undefined;
    }
    if (contact === null) {
      return null;
    }

    return {
      name: this.normalizeRequiredText("emergencyContact.name", contact.name),
      phone: this.normalizeRequiredText(
        "emergencyContact.phone",
        contact.phone,
      ),
      relationship: this.normalizeOptionalText(contact.relationship) ?? null,
    };
  }

  private normalizeBankAccount(
    bankAccount: DriverProfileBankAccount | null | undefined,
  ) {
    if (bankAccount === undefined) {
      return undefined;
    }
    if (bankAccount === null) {
      return null;
    }

    return {
      bankName: this.normalizeRequiredText(
        "bankAccount.bankName",
        bankAccount.bankName,
      ),
      accountName: this.normalizeRequiredText(
        "bankAccount.accountName",
        bankAccount.accountName,
      ),
      accountNumberMasked: this.normalizeRequiredText(
        "bankAccount.accountNumberMasked",
        bankAccount.accountNumberMasked,
      ),
    };
  }

  private clone(profile: DriverProfileRecord): DriverProfileRecord {
    return {
      ...profile,
      emergencyContact: cloneEmergencyContact(profile.emergencyContact),
      bankAccount: cloneBankAccount(profile.bankAccount),
      deviceBindings: cloneDeviceBindings(profile.deviceBindings),
    };
  }

  private buildAuditSummary(profile: DriverProfileRecord) {
    return {
      driverId: profile.driverId,
      name: maskName(profile.name),
      ...(profile.driverSurname !== undefined && {
        driverSurnameConfigured: true,
      }),
      phone: maskPhone(profile.phone),
      email: maskEmail(profile.email),
      photoConfigured: profile.photoUrl !== null,
      emergencyContact: profile.emergencyContact
        ? {
            name: maskName(profile.emergencyContact.name),
            phone: maskPhone(profile.emergencyContact.phone),
            relationship: profile.emergencyContact.relationship,
          }
        : null,
      bankAccount: profile.bankAccount
        ? {
            bankName: profile.bankAccount.bankName,
            accountName: maskName(profile.bankAccount.accountName),
            accountNumberMasked: profile.bankAccount.accountNumberMasked,
          }
        : null,
      deviceBindings: profile.deviceBindings.map((binding) => ({
        bindingId: binding.bindingId,
        deviceId: binding.deviceId,
        deviceLabel: binding.deviceLabel,
        status: binding.status,
        issuedAt: binding.issuedAt,
        refreshedAt: binding.refreshedAt,
        revokedAt: binding.revokedAt,
      })),
      updatedAt: profile.updatedAt,
    };
  }

  private getActiveTransactionToken(): object | undefined {
    return this.repository?.getActiveTransactionToken?.();
  }

  private getOrCreateTxProfileMap(
    txToken: object,
  ): Map<string, DriverProfileRecord | null> {
    let map = this.txProfiles.get(txToken);
    if (!map) {
      map = new Map<string, DriverProfileRecord | null>();
      this.txProfiles.set(txToken, map);
    }
    return map;
  }

  private getTxDeviceBindingWriteVersion(
    txToken: object,
    driverId: string,
  ): number {
    return this.txDeviceBindingWriteVersions.get(txToken)?.get(driverId) ?? 0;
  }

  private bumpTxDeviceBindingWriteVersion(
    txToken: object,
    driverId: string,
  ): number {
    let map = this.txDeviceBindingWriteVersions.get(txToken);
    if (!map) {
      map = new Map<string, number>();
      this.txDeviceBindingWriteVersions.set(txToken, map);
    }
    const next = (map.get(driverId) ?? 0) + 1;
    map.set(driverId, next);
    return next;
  }

  private nextDeviceBindingOperationSeq(driverId: string): number {
    const next = (this.deviceBindingOperationSeq.get(driverId) ?? 0) + 1;
    this.deviceBindingOperationSeq.set(driverId, next);
    return next;
  }

  private getDeviceBindingWriteVersion(driverId: string): number {
    return this.deviceBindingWriteVersions.get(driverId) ?? 0;
  }

  private getPersistedDeviceBindingVersion(driverId: string): number {
    return this.persistedDeviceBindingVersions.get(driverId) ?? 0;
  }

  private markPersistedDeviceBindingVersion(
    driverId: string,
    version: number,
  ): void {
    const current = this.getPersistedDeviceBindingVersion(driverId);
    if (version > current) {
      this.persistedDeviceBindingVersions.set(driverId, version);
    }
  }

  private getProfileWriteVersion(driverId: string): number {
    return this.profileWriteVersions.get(driverId) ?? 0;
  }

  private bumpProfileWriteVersion(driverId: string): void {
    this.profileWriteVersions.set(
      driverId,
      this.getProfileWriteVersion(driverId) + 1,
    );
  }

  private setLocalDeviceBindingState(
    profile: DriverProfileRecord,
    txToken?: object,
  ): number {
    const operationSeq = this.nextDeviceBindingOperationSeq(profile.driverId);
    if (txToken) {
      this.getOrCreateTxProfileMap(txToken).set(
        profile.driverId,
        this.clone(profile),
      );
      this.bumpTxDeviceBindingWriteVersion(txToken, profile.driverId);
      return operationSeq;
    }

    this.profiles.set(profile.driverId, this.clone(profile));
    this.deviceBindingWriteVersions.set(
      profile.driverId,
      this.getDeviceBindingWriteVersion(profile.driverId) + 1,
    );
    return operationSeq;
  }

  private enqueueProfileWrite<T>(
    driverId: string,
    write: () => Promise<T>,
  ): Promise<T> {
    const previous = this.profileWrites.get(driverId) ?? Promise.resolve();
    const result = previous.then(write);
    const settled = result.then(
      () => {},
      () => {},
    );
    this.profileWrites.set(driverId, settled);
    void settled.then(() => {
      if (this.profileWrites.get(driverId) === settled) {
        this.profileWrites.delete(driverId);
      }
    });
    return result;
  }

  private async saveProfile(
    profile: DriverProfileRecord,
    context: string,
    patch?: DriverProfileUpdatePatch,
    options?: { createOnly?: boolean; deferLocalPublish?: boolean },
  ) {
    if (!this.repository?.isEnabled()) {
      throw new ApiRequestError(
        503,
        "DRIVER_PROFILE_STORAGE_UNAVAILABLE",
        "Driver profile storage is unavailable.",
      );
    }

    const beforeDeviceVersion = this.getDeviceBindingWriteVersion(
      profile.driverId,
    );
    let previous: DriverProfileRecord | null = null;
    let committed: DriverProfileRecord | null | undefined;
    try {
      if (options?.createOnly) {
        committed = await this.repository.create(profile);
      } else if (typeof this.repository.upsertWithPrevious === "function") {
        const result = await this.repository.upsertWithPrevious(profile, patch);
        previous = result?.previous ?? null;
        committed = result?.record;
      } else {
        committed = await this.repository.upsert(profile, patch);
      }
      if (committed) profile = committed;
    } catch (error) {
      this.repository.reportPersistenceFailure(error, context);
      throw error;
    }

    if (options?.createOnly && committed === null) {
      throw new ApiRequestError(
        409,
        "DRIVER_PROFILE_EXISTS",
        "Driver profile already exists for this driver.",
        { driverId: profile.driverId },
      );
    }

    // Response and audit always reflect the committed DB version. Device
    // writers keep their existing synchronous local behavior: when a local
    // binding mutated while this save awaited storage, preserve those pending
    // bindings in the local cache while their queued deviceBindingsOnly writes
    // flush behind this save.
    const saved = profile;
    const publishLocal = () => {
      const latest = this.profiles.get(profile.driverId);
      const next =
        latest &&
        this.getDeviceBindingWriteVersion(profile.driverId) !==
          beforeDeviceVersion
          ? {
              ...profile,
              deviceBindings: cloneDeviceBindings(latest.deviceBindings),
              updatedAt: latest.updatedAt,
            }
          : saved;
      this.profiles.set(profile.driverId, this.clone(next));
      this.bumpProfileWriteVersion(profile.driverId);
    };

    const requiresExistingEmergencyContact =
      patch?.emergencyContact !== undefined &&
      patch.emergencyContact !== null &&
      (patch.emergencyContact.name === undefined ||
        patch.emergencyContact.phone === undefined);
    if (
      requiresExistingEmergencyContact &&
      committed &&
      committed.emergencyContact === null
    ) {
      publishLocal();
      throw new ApiRequestError(
        409,
        "DRIVER_PROFILE_EMERGENCY_CONTACT_CONFLICT",
        "Emergency contact was cleared elsewhere; reload and enter a complete emergency contact.",
        { field: "emergencyContact" },
      );
    }

    if (!options?.deferLocalPublish) {
      publishLocal();
    }

    return { previous, saved, publishLocal };
  }

  private persist(
    profile: DriverProfileRecord,
    context: string,
    txToken: object | undefined,
    operationSeq: number,
  ) {
    if (!this.repository) return;

    const snapshot = this.clone(profile);
    const runDevicePersist = async () => {
      if (
        this.getPersistedDeviceBindingVersion(profile.driverId) >= operationSeq
      ) {
        return;
      }
      // Only device fields belong to this inherited writer. A snapshot captured
      // before an awaited profile save must not revert its acknowledged fields.
      const profileWriteVersionBeforeUpsert = this.getProfileWriteVersion(
        profile.driverId,
      );
      const current = this.resolveBaseProfileForContext(
        profile.driverId,
        txToken,
      );
      const committed = await this.repository!.upsert(
        {
          ...current,
          deviceBindings: snapshot.deviceBindings,
          updatedAt: current.updatedAt,
        },
        { deviceBindingsOnly: true },
      );
      this.markPersistedDeviceBindingVersion(profile.driverId, operationSeq);
      if (!committed) {
        return;
      }
      if (txToken) {
        const txMap = this.getOrCreateTxProfileMap(txToken);
        const txLatest = txMap.get(profile.driverId);
        if (txLatest) {
          txMap.set(
            profile.driverId,
            this.clone({
              ...committed,
              deviceBindings: cloneDeviceBindings(txLatest.deviceBindings),
              updatedAt: txLatest.updatedAt,
            }),
          );
        } else {
          txMap.set(profile.driverId, this.clone(committed));
        }
        return;
      }
      if (
        this.getProfileWriteVersion(profile.driverId) ===
        profileWriteVersionBeforeUpsert
      ) {
        const latest = this.profiles.get(profile.driverId);
        if (latest) {
          this.profiles.set(
            profile.driverId,
            this.clone({
              ...committed,
              deviceBindings: cloneDeviceBindings(latest.deviceBindings),
              updatedAt: latest.updatedAt,
            }),
          );
          this.bumpProfileWriteVersion(profile.driverId);
        }
      }
    };

    if (txToken || this.repository.hasActiveTransaction?.()) {
      void runDevicePersist().catch((error: unknown) => {
        this.repository!.reportPersistenceFailure(error, context);
      });
      return;
    }

    void this.enqueueProfileWrite(profile.driverId, runDevicePersist).catch(
      (error: unknown) => {
        this.repository!.reportPersistenceFailure(error, context);
      },
    );
  }

  private recordAudit(
    input: Omit<AuditLogRecord, "auditId" | "createdAt" | "requestId">,
    requestId?: string,
  ) {
    const log = { ...input };
    if (requestId) {
      (log as { requestId?: string }).requestId = requestId;
    }
    this.auditNotificationService.recordAuditLog(log);
  }
}
