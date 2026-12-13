import { HttpStatus, Injectable, Logger, Optional } from "@nestjs/common";
import type {
  AdapterHealthRecord,
  PlatformEligibility,
  PlatformBindingState,
  PlatformCode,
  PlatformPresenceAdapterStatusRecord,
  PlatformPresenceDispatchBlock,
  PlatformPresenceRecord,
  PlatformPresenceSummary,
} from "@drts/contracts";
import { PLATFORM_CODE_REGISTRY } from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import { DriverLeaveService } from "../driver-leave/driver-leave.service";
import { ForwarderService } from "../forwarder/forwarder.service";
import {
  FORWARDER_SANDBOX_PLATFORM_CODE,
  SandboxAdapter,
} from "../forwarder/sandbox.adapter";
import { PlatformPresenceRepository } from "./platform-presence.repository";

function isoNow() {
  return new Date().toISOString();
}

// A platform-presence record claiming "online" (or "busy") with no heartbeat
// newer than this is treated as disconnected: the driver's app stopped
// reporting in without an explicit offline transition, so the last known
// status can no longer be trusted as a live signal.
const PRESENCE_HEARTBEAT_STALE_MS = 5 * 60 * 1000;

// Serializes read-modify-write mutations per (driverId, platformCode) across
// service instances that share the same backing `memory` Map. Multi-instance
// deployments backed by PostgreSQL rely on conditional atomic SQL in
// PlatformPresenceRepository (`bindIfUnbound`, `updateWhileBound`,
// `unbindBoundAccount`) so stale writes can never resurrect an unbound row.
const sharedMemoryMutationQueues = new WeakMap<
  Map<string, Map<string, PlatformPresenceRecord>>,
  Map<string, Promise<unknown>>
>();

@Injectable()
export class PlatformPresenceService {
  private readonly logger = new Logger(PlatformPresenceService.name);

  // in-memory fallback storage: driverId -> platformCode -> record
  private memory: Map<string, Map<string, PlatformPresenceRecord>> = new Map();

  constructor(
    @Optional() private readonly repo?: PlatformPresenceRepository,
    @Optional() private readonly forwarderService?: ForwarderService,
    // Nest must resolve the leave authority in the application graph.
    private readonly driverLeaveService?: DriverLeaveService,
    @Optional() private readonly sandboxAdapter?: SandboxAdapter,
  ) {}

  private dbEnabled(): boolean {
    return this.repo?.isEnabled() ?? false;
  }

  private async listStoredForDriver(
    driverId: string,
  ): Promise<PlatformPresenceRecord[]> {
    const map = this.memory.get(driverId);
    const records = this.dbEnabled()
      ? await this.repo!.listByDriver(driverId)
      : map
        ? Array.from(map.values())
        : [];
    return records;
  }

  async listForDriver(driverId: string): Promise<PlatformPresenceRecord[]> {
    const records = await this.listStoredForDriver(driverId);
    const context = await this.resolveSuspensionContext(driverId);
    if (!context.onLeave && !context.incidentHeld) {
      // Return stored references directly when un-suppressed so existing
      // unit-test fixtures that inspect or adjust in-memory rows work as
      // expected without cloning.
      return records;
    }
    // Read-time overlay preserves the platform's own eligibility and restores
    // it when leave or incident hold ends, without writing a sticky flag.
    return records.map((record) =>
      this.hasBoundAccount(record) || record.status !== "offline"
        ? {
            ...record,
            eligibility: "ineligible" as const,
          }
        : record,
    );
  }

  private runExclusive<T>(
    driverId: string,
    platformCode: PlatformCode,
    task: () => Promise<T>,
  ): Promise<T> {
    let queues = sharedMemoryMutationQueues.get(this.memory);
    if (!queues) {
      queues = new Map<string, Promise<unknown>>();
      sharedMemoryMutationQueues.set(this.memory, queues);
    }
    const key = `${driverId}:${platformCode}`;
    const previous = queues.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    queues.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  private getMemoryBucket(
    driverId: string,
  ): Map<string, PlatformPresenceRecord> {
    let bucket = this.memory.get(driverId);
    if (!bucket) {
      bucket = new Map<string, PlatformPresenceRecord>();
      this.memory.set(driverId, bucket);
    }
    return bucket;
  }

  private computeReauthRequired(tokenExpiresAt?: string | null): boolean {
    if (!tokenExpiresAt) return false;
    const now = Date.now();
    const expires = new Date(tokenExpiresAt).getTime();
    const thresholdMs = 72 * 60 * 60 * 1000; // 72h re-auth warning window
    return expires <= now + thresholdMs;
  }

  private computeEffectiveReauthRequired(
    record: Pick<PlatformPresenceRecord, "reauthRequired" | "tokenExpiresAt">,
  ): boolean {
    return (
      Boolean(record.reauthRequired) ||
      this.computeReauthRequired(record.tokenExpiresAt)
    );
  }

  private throwNotBound(
    driverId: string,
    platformCode: PlatformCode,
    message = `Bind a ${platformCode} account before changing presence.`,
  ): never {
    throw new ApiRequestError(
      HttpStatus.CONFLICT,
      "PLATFORM_ACCOUNT_NOT_BOUND",
      message,
      { driverId, platformCode },
    );
  }

  private async persistFirstBind(
    record: PlatformPresenceRecord,
  ): Promise<PlatformPresenceRecord | null> {
    if (this.dbEnabled()) {
      return this.repo!.bindIfUnbound(record);
    }
    const bucket = this.getMemoryBucket(record.driverId);
    const current = bucket.get(record.platformCode);
    if (current?.accountId?.trim()) {
      return null;
    }
    bucket.set(record.platformCode, record);
    return record;
  }

  private async persistBoundMutation(
    record: PlatformPresenceRecord,
    expectedAccountId: string,
  ): Promise<PlatformPresenceRecord | null> {
    if (this.dbEnabled()) {
      return this.repo!.updateWhileBound(record, expectedAccountId);
    }
    const bucket = this.getMemoryBucket(record.driverId);
    const current = bucket.get(record.platformCode);
    if (current?.accountId?.trim() !== expectedAccountId) {
      return null;
    }
    bucket.set(record.platformCode, record);
    return record;
  }

  private async persistUnbindMutation(
    record: PlatformPresenceRecord,
    expectedAccountId: string,
  ): Promise<PlatformPresenceRecord | null> {
    if (this.dbEnabled()) {
      return this.repo!.unbindBoundAccount(record, expectedAccountId);
    }
    const bucket = this.getMemoryBucket(record.driverId);
    const current = bucket.get(record.platformCode);
    if (current?.accountId?.trim() !== expectedAccountId) {
      return null;
    }
    bucket.set(record.platformCode, record);
    return record;
  }

  private async persistUnboundLegacyMutation(
    record: PlatformPresenceRecord,
  ): Promise<PlatformPresenceRecord> {
    if (this.dbEnabled()) {
      return this.repo!.upsert(record);
    }
    this.getMemoryBucket(record.driverId).set(record.platformCode, record);
    return record;
  }

  // Platforms with a confirmed bind/unbind flow (currently only the
  // forwarder sandbox); other platform codes have no adapter wired for
  // account confirmation yet, so presence on them is not gated on binding.
  private bindableAdapterPlatformCodes(): PlatformCode[] {
    return [this.sandboxAdapter?.platformCode ?? FORWARDER_SANDBOX_PLATFORM_CODE];
  }

  private requiresAccountBinding(platformCode: PlatformCode): boolean {
    return this.bindableAdapterPlatformCodes().includes(platformCode);
  }

  private resolveBindableAdapter(platformCode: PlatformCode): SandboxAdapter | null {
    return this.sandboxAdapter && this.sandboxAdapter.platformCode === platformCode
      ? this.sandboxAdapter
      : null;
  }

  async setOnline(
    driverId: string,
    platformCode: PlatformCode,
    tokenExpiresAt?: string | null,
  ): Promise<PlatformPresenceRecord> {
    return this.runExclusive(driverId, platformCode, async () => {
      await this.driverLeaveService?.assertDriverCanGoOnline(driverId);
      const existing = (await this.listStoredForDriver(driverId)).find(
        (r) => r.platformCode === platformCode,
      );

      const requiresBinding = this.requiresAccountBinding(platformCode);
      const existingAccountId = existing?.accountId?.trim() || null;
      if (requiresBinding && !existingAccountId) {
        this.throwNotBound(
          driverId,
          platformCode,
          `Bind a ${platformCode} account before going online.`,
        );
      }

      const nextTokenExpiresAt =
        tokenExpiresAt !== undefined
          ? tokenExpiresAt
          : (existing?.tokenExpiresAt ?? null);
      const nextReauthRequired =
        tokenExpiresAt !== undefined && tokenExpiresAt !== null
          ? this.computeReauthRequired(tokenExpiresAt)
          : this.computeEffectiveReauthRequired({
              reauthRequired: existing?.reauthRequired ?? false,
              tokenExpiresAt: nextTokenExpiresAt,
            });

      const record: PlatformPresenceRecord = {
        driverId,
        platformCode,
        accountId: existingAccountId,
        status: "online",
        eligibility: existing?.eligibility ?? ("eligible" as PlatformEligibility),
        tokenExpiresAt: nextTokenExpiresAt,
        reauthRequired: nextReauthRequired,
        lastOnlineAt: isoNow(),
        lastOfflineAt: existing?.lastOfflineAt ?? null,
        lastHeartbeatAt: isoNow(),
        updatedAt: isoNow(),
      };

      const saved = requiresBinding
        ? await this.persistBoundMutation(record, existingAccountId!)
        : await this.persistUnboundLegacyMutation(record);
      if (!saved) {
        this.throwNotBound(
          driverId,
          platformCode,
          `Bind a ${platformCode} account before going online.`,
        );
      }
      return this.attachBindingState(saved);
    });
  }

  async bindAccount(
    driverId: string,
    platformCode: PlatformCode,
    accountId: string | null,
  ): Promise<PlatformPresenceRecord> {
    return this.runExclusive(driverId, platformCode, async () => {
      const adapter = this.resolveBindableAdapter(platformCode);
      if (!adapter) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "PLATFORM_BINDING_UNSUPPORTED",
          `Account binding is not available for platform ${platformCode}.`,
          { driverId, platformCode },
        );
      }

      const existing = (await this.listStoredForDriver(driverId)).find(
        (r) => r.platformCode === platformCode,
      );
      const existingAccountId = existing?.accountId?.trim() || null;
      const requestedAccountId = accountId?.trim() || null;
      if (
        existingAccountId &&
        requestedAccountId &&
        requestedAccountId !== existingAccountId
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "PLATFORM_ACCOUNT_ALREADY_BOUND",
          `Unbind ${platformCode} account ${existingAccountId} before binding a different account.`,
          { driverId, platformCode, existingAccountId, requestedAccountId },
        );
      }

      const confirmed = await adapter.bindAccount({
        driverId,
        accountId: requestedAccountId ?? existingAccountId,
      });

      if (existingAccountId && confirmed.accountId !== existingAccountId) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "PLATFORM_ACCOUNT_ALREADY_BOUND",
          `Unbind ${platformCode} account ${existingAccountId} before binding a different account.`,
          {
            driverId,
            platformCode,
            existingAccountId,
            requestedAccountId: confirmed.accountId,
          },
        );
      }

      // Case 2: idempotent retry of the already-bound account preserves its
      // current status, eligibility restriction, expiry, and reauth state.
      if (existingAccountId && confirmed.accountId === existingAccountId && existing) {
        const retryRecord: PlatformPresenceRecord = {
          driverId,
          platformCode,
          accountId: confirmed.accountId,
          status: existing.status,
          eligibility: existing.eligibility,
          tokenExpiresAt: existing.tokenExpiresAt,
          reauthRequired: this.computeEffectiveReauthRequired(existing),
          lastOnlineAt: existing.lastOnlineAt,
          lastOfflineAt: existing.lastOfflineAt,
          lastHeartbeatAt: existing.lastHeartbeatAt,
          updatedAt: isoNow(),
        };
        const updated = await this.persistBoundMutation(
          retryRecord,
          existingAccountId,
        );
        if (updated) {
          return this.attachBindingState(updated);
        }
        // Concurrent unbind cleared the binding between read and write;
        // fall through to clean first-bind below.
      }

      // Case 1: first bind (or re-bind after unbind / legacy unbound row)
      // starts from a clean bound_offline slate without inheriting stale
      // online/busy/heartbeat/token state.
      const cleanRecord: PlatformPresenceRecord = {
        driverId,
        platformCode,
        accountId: confirmed.accountId,
        status: "offline",
        eligibility: "eligible",
        tokenExpiresAt: null,
        reauthRequired: false,
        lastOnlineAt: null,
        lastOfflineAt: null,
        lastHeartbeatAt: null,
        updatedAt: isoNow(),
      };

      const bound = await this.persistFirstBind(cleanRecord);
      if (bound) {
        return this.attachBindingState(bound);
      }

      const latest = (await this.listStoredForDriver(driverId)).find(
        (r) => r.platformCode === platformCode,
      );
      if (latest?.accountId?.trim() === confirmed.accountId) {
        return this.attachBindingState(latest);
      }
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "PLATFORM_ACCOUNT_ALREADY_BOUND",
        `Unbind ${platformCode} before binding a different account.`,
        { driverId, platformCode },
      );
    });
  }

  async unbindAccount(
    driverId: string,
    platformCode: PlatformCode,
  ): Promise<PlatformPresenceRecord> {
    return this.runExclusive(driverId, platformCode, async () => {
      // Reject exactly like bindAccount for a platform with no confirmed
      // adapter: a record can only have gotten a bound accountId through a
      // path this service controls (bindAccount, or a pre-existing legacy
      // row), and unbind must not be laxer than bind about which platforms
      // it will act on.
      const adapter = this.resolveBindableAdapter(platformCode);
      if (!adapter) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "PLATFORM_BINDING_UNSUPPORTED",
          `Account binding is not available for platform ${platformCode}.`,
          { driverId, platformCode },
        );
      }

      const existing = (await this.listStoredForDriver(driverId)).find(
        (r) => r.platformCode === platformCode,
      );
      const existingAccountId = existing?.accountId?.trim();
      if (!existingAccountId) {
        this.throwNotBound(
          driverId,
          platformCode,
          `No ${platformCode} account is bound for this driver.`,
        );
      }

      await adapter.unbindAccount({ driverId, accountId: existingAccountId });

      // Unbinding also takes the platform offline: an "online" status with no
      // bound account is meaningless, and the driver can no longer be live on
      // a platform it is no longer bound to.
      const record: PlatformPresenceRecord = {
        driverId,
        platformCode,
        accountId: null,
        status: "offline",
        eligibility: "pending",
        tokenExpiresAt: null,
        reauthRequired: false,
        lastOnlineAt: existing!.lastOnlineAt,
        lastOfflineAt: isoNow(),
        lastHeartbeatAt: null,
        updatedAt: isoNow(),
      };

      const saved = await this.persistUnbindMutation(record, existingAccountId);
      if (!saved) {
        this.throwNotBound(
          driverId,
          platformCode,
          `No ${platformCode} account is bound for this driver.`,
        );
      }
      return this.attachBindingState(saved);
    });
  }

  async setOffline(
    driverId: string,
    platformCode: PlatformCode,
  ): Promise<PlatformPresenceRecord> {
    return this.runExclusive(driverId, platformCode, async () => {
      const existing = (await this.listStoredForDriver(driverId)).find(
        (r) => r.platformCode === platformCode,
      );

      const requiresBinding = this.requiresAccountBinding(platformCode);
      const existingAccountId = existing?.accountId?.trim() || null;
      if (requiresBinding && !existingAccountId) {
        this.throwNotBound(
          driverId,
          platformCode,
          `Bind a ${platformCode} account before going offline.`,
        );
      }

      const record: PlatformPresenceRecord = {
        driverId,
        platformCode,
        accountId: existingAccountId,
        status: "offline",
        eligibility: existing?.eligibility ?? ("eligible" as PlatformEligibility),
        tokenExpiresAt: existing?.tokenExpiresAt ?? null,
        reauthRequired: this.computeEffectiveReauthRequired({
          reauthRequired: existing?.reauthRequired ?? false,
          tokenExpiresAt: existing?.tokenExpiresAt ?? null,
        }),
        lastOnlineAt: existing?.lastOnlineAt ?? null,
        lastOfflineAt: isoNow(),
        lastHeartbeatAt: existing?.lastHeartbeatAt ?? null,
        updatedAt: isoNow(),
      };

      const saved = requiresBinding
        ? await this.persistBoundMutation(record, existingAccountId!)
        : await this.persistUnboundLegacyMutation(record);
      if (!saved) {
        this.throwNotBound(
          driverId,
          platformCode,
          `Bind a ${platformCode} account before going offline.`,
        );
      }
      return this.attachBindingState(saved);
    });
  }

  // Set when a forwarder-integrated platform reports the driver as actively
  // engaged (e.g. an accepted/in-progress trip on that platform). A busy
  // driver is physically committed elsewhere and must not also receive an
  // owned-fleet dispatch.
  async setBusy(
    driverId: string,
    platformCode: PlatformCode,
  ): Promise<PlatformPresenceRecord> {
    return this.runExclusive(driverId, platformCode, async () => {
      const existing = (await this.listStoredForDriver(driverId)).find(
        (r) => r.platformCode === platformCode,
      );

      const requiresBinding = this.requiresAccountBinding(platformCode);
      const existingAccountId = existing?.accountId?.trim() || null;
      if (requiresBinding && !existingAccountId) {
        this.throwNotBound(
          driverId,
          platformCode,
          `Bind a ${platformCode} account before reporting busy status.`,
        );
      }

      const record: PlatformPresenceRecord = {
        driverId,
        platformCode,
        accountId: existingAccountId,
        status: "busy",
        eligibility: existing?.eligibility ?? ("eligible" as PlatformEligibility),
        tokenExpiresAt: existing?.tokenExpiresAt ?? null,
        reauthRequired: this.computeEffectiveReauthRequired({
          reauthRequired: existing?.reauthRequired ?? false,
          tokenExpiresAt: existing?.tokenExpiresAt ?? null,
        }),
        lastOnlineAt: existing?.lastOnlineAt ?? isoNow(),
        lastOfflineAt: existing?.lastOfflineAt ?? null,
        lastHeartbeatAt: isoNow(),
        updatedAt: isoNow(),
      };

      const saved = requiresBinding
        ? await this.persistBoundMutation(record, existingAccountId!)
        : await this.persistUnboundLegacyMutation(record);
      if (!saved) {
        this.throwNotBound(
          driverId,
          platformCode,
          `Bind a ${platformCode} account before reporting busy status.`,
        );
      }
      return this.attachBindingState(saved);
    });
  }

  // Liveness ping for a platform binding, independent of an online/offline
  // status transition. Lets a long-lived "online"/"busy" status stay
  // verifiably live instead of going stale the instant it is set.
  async recordHeartbeat(
    driverId: string,
    platformCode: PlatformCode,
  ): Promise<PlatformPresenceRecord | null> {
    return this.runExclusive(driverId, platformCode, async () => {
      const existing = (await this.listStoredForDriver(driverId)).find(
        (r) => r.platformCode === platformCode,
      );
      if (!existing) {
        return null;
      }

      const requiresBinding = this.requiresAccountBinding(platformCode);
      const existingAccountId = existing.accountId?.trim() || null;
      if (requiresBinding && !existingAccountId) {
        return null;
      }

      const record: PlatformPresenceRecord = {
        ...existing,
        reauthRequired: this.computeEffectiveReauthRequired(existing),
        lastHeartbeatAt: isoNow(),
        updatedAt: isoNow(),
      };

      const saved = requiresBinding
        ? await this.persistBoundMutation(record, existingAccountId!)
        : await this.persistUnboundLegacyMutation(record);
      if (!saved) {
        return null;
      }
      return this.attachBindingState(saved);
    });
  }

  // Live suspension signals for a driver, resolved fresh on every read
  // instead of trusted from a stored flag: a leave or an incident hold can
  // start or end with no write to this service's own records, so a value
  // cached on the presence row would go stale. `onLeave` is the existing
  // driver-leave authority (maps to the "suspended" binding state);
  // `incidentHeld` is an active, unlifted, unexpired ops/incident/SOS
  // matching suppression on `ops.phase1_driver_matching_suppressions` that
  // is NOT the leave authority's own row (reason_code 'DRIVER_ON_LEAVE') --
  // the distinct "incident_hold" binding state from contract §4.
  private async resolveSuspensionContext(
    driverId: string,
  ): Promise<{ onLeave: boolean; incidentHeld: boolean }> {
    const [onLeave, incidentHeld] = await Promise.all([
      this.driverLeaveService?.isDriverOnLeave(driverId) ?? Promise.resolve(false),
      this.repo?.hasActiveIncidentHold(driverId) ?? Promise.resolve(false),
    ]);
    return { onLeave: Boolean(onLeave), incidentHeld: Boolean(incidentHeld) };
  }

  // Pure derivation of the 7 binding states from the already-owned presence
  // fields, live suspension context, and (if known) adapter health; never
  // persisted as its own column, so it is always fresh and needs no
  // migration. `reauthRequired` preserves any explicit `reauthRequired` flag
  // as well as live `tokenExpiresAt` expiry evaluation.
  private computeBindingState(
    record: PlatformPresenceRecord,
    context: { onLeave: boolean; incidentHeld: boolean },
    adapterStatus?: PlatformPresenceAdapterStatusRecord,
  ): PlatformBindingState {
    if (!record.accountId?.trim()) {
      return "not_bound";
    }
    if (context.incidentHeld) {
      return "incident_hold";
    }
    if (context.onLeave || record.eligibility === "ineligible") {
      return "suspended";
    }
    if (this.computeEffectiveReauthRequired(record)) {
      return "reauth_required";
    }
    if (adapterStatus?.status === "degraded" || adapterStatus?.status === "down") {
      return "degraded";
    }
    return record.status === "offline" ? "bound_offline" : "bound_online";
  }

  private decoratePresenceRecord(
    record: PlatformPresenceRecord,
    context: { onLeave: boolean; incidentHeld: boolean },
    adapterStatus?: PlatformPresenceAdapterStatusRecord,
  ): PlatformPresenceRecord {
    const hasAccount = this.hasBoundAccount(record);
    const effectiveEligibility: PlatformEligibility =
      (context.onLeave || context.incidentHeld) &&
      (hasAccount || record.status !== "offline")
        ? "ineligible"
        : record.eligibility;
    const effectiveReauthRequired = this.computeEffectiveReauthRequired(record);
    const effectiveRecord: PlatformPresenceRecord = {
      ...record,
      eligibility: effectiveEligibility,
      reauthRequired: effectiveReauthRequired,
    };
    const bindingState = this.computeBindingState(
      effectiveRecord,
      context,
      adapterStatus,
    );
    const canReceiveOrders =
      bindingState === "bound_online" &&
      record.status === "online" &&
      effectiveEligibility === "eligible" &&
      !effectiveReauthRequired &&
      adapterStatus?.status !== "degraded" &&
      adapterStatus?.status !== "down";
    return {
      ...effectiveRecord,
      bindingState,
      canReceiveOrders,
    };
  }

  // Used by every mutating endpoint (bind/unbind/online/offline/busy/
  // heartbeat) to shape its response. Resolving the same live suspension
  // context here that `summary()` resolves for GET keeps an immediate
  // mutation response consistent with the very next read -- e.g. binding
  // while on leave returns "suspended" + "ineligible" + canReceiveOrders:false,
  // matching the very next GET.
  private async attachBindingState(
    record: PlatformPresenceRecord,
  ): Promise<PlatformPresenceRecord> {
    const context = await this.resolveSuspensionContext(record.driverId);
    const adapterStatus = this.mapAdapterStatus(
      record.platformCode,
      this.listAdapterHealthSafely(),
    );
    return this.decoratePresenceRecord(record, context, adapterStatus);
  }

  private buildNotBoundRecord(
    driverId: string,
    platformCode: PlatformCode,
  ): PlatformPresenceRecord {
    return {
      driverId,
      platformCode,
      accountId: null,
      status: "offline",
      eligibility: "pending",
      tokenExpiresAt: null,
      reauthRequired: false,
      lastOnlineAt: null,
      lastOfflineAt: null,
      lastHeartbeatAt: null,
      updatedAt: isoNow(),
      bindingState: "not_bound",
      canReceiveOrders: false,
    };
  }

  private isHeartbeatStale(
    record: PlatformPresenceRecord,
    nowMs: number,
  ): boolean {
    if (!record.lastHeartbeatAt) {
      return true;
    }
    return (
      nowMs - new Date(record.lastHeartbeatAt).getTime() >
      PRESENCE_HEARTBEAT_STALE_MS
    );
  }

  // Only a record with a bound platform account says anything about whether
  // the driver is reachable on that platform. Records without one were left
  // by the driver app's old in-app bind form and on/off toggles: the app
  // never sent platform heartbeats, so they went stale and blocked the
  // driver's own fleet dispatch with no way to clear them.
  private hasBoundAccount(record: PlatformPresenceRecord): boolean {
    return Boolean(record.accountId?.trim());
  }

  // forwarder_sandbox is a non-production test harness (see
  // docs/02-architecture/forwarder-sandbox-provider.md: "must never be
  // presented as production evidence") and must never gate owned-fleet
  // dispatch -- a driver binding it to exercise the Driver App binding UI
  // (or its heartbeat going stale, or the sandbox reporting busy) is not
  // real external-platform activity and must not block queueing,
  // assignment, or candidate selection.
  private isNonProductionPlatform(platformCode: PlatformCode): boolean {
    return platformCode === FORWARDER_SANDBOX_PLATFORM_CODE;
  }

  // Consulted by owned-fleet dispatch eligibility (listDispatchCandidates /
  // assertAssignmentEligibilityRecheck) so a driver who is busy or
  // disconnected on another bound platform is not also handed an owned
  // dispatch. A driver with no presence records at all (never bound to an
  // external platform) is never blocked here -- absence of data is not a
  // busy/offline signal. Neither are offline or stale records without a
  // bound account (see hasBoundAccount). A busy report still blocks
  // whatever the account: it says the driver is carrying someone elsewhere.
  async findDispatchBlockingPresence(
    driverId: string,
    now: Date = new Date(),
  ): Promise<PlatformPresenceDispatchBlock | null> {
    const allRecords = (await this.listForDriver(driverId)).filter(
      (r) => !this.isNonProductionPlatform(r.platformCode),
    );

    const busy = allRecords.find((r) => r.status === "busy");
    if (busy) {
      return { platformCode: busy.platformCode, reason: "busy" };
    }

    const records = allRecords.filter((r) => this.hasBoundAccount(r));
    if (records.length === 0) {
      return null;
    }

    const nowMs = now.getTime();

    const liveOnline = records.find(
      (r) => r.status === "online" && !this.isHeartbeatStale(r, nowMs),
    );
    if (liveOnline) {
      return null;
    }

    // Every record is either explicitly offline, or claims "online" with a
    // heartbeat that has gone stale -- either way, nothing here confirms the
    // driver is currently live and reachable on any platform.
    const staleOnline = records.find(
      (r) => r.status === "online" && this.isHeartbeatStale(r, nowMs),
    );
    if (staleOnline) {
      return {
        platformCode: staleOnline.platformCode,
        reason: "heartbeat_expired",
      };
    }

    return { platformCode: records[0]!.platformCode, reason: "offline" };
  }

  private listAdapterHealthSafely(): AdapterHealthRecord[] {
    try {
      return this.forwarderService?.listAdapterHealth() ?? [];
    } catch (error) {
      this.logger.warn(
        `Failed to read forwarder adapter health for platform presence summary: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  private mapAdapterStatus(
    platformCode: PlatformCode,
    adapterHealth: AdapterHealthRecord[],
  ): PlatformPresenceAdapterStatusRecord {
    const adapterKey =
      PLATFORM_CODE_REGISTRY[platformCode]?.forwarderAdapterKey;
    if (!adapterKey) {
      return {
        platformCode,
        status: "unknown",
        blockingReason: null,
        lastSyncAt: null,
      };
    }

    const adapter = adapterHealth.find(
      (record) => record.platformCode === adapterKey,
    );

    if (!adapter) {
      return {
        platformCode,
        status: "unknown",
        blockingReason: null,
        lastSyncAt: null,
      };
    }

    return {
      platformCode,
      status: adapter.status,
      blockingReason:
        adapter.status === "healthy"
          ? null
          : adapter.status === "degraded"
            ? "平台連線異常，接單可能延遲"
            : "平台轉接服務中斷，暫時無法接單",
      lastSyncAt: adapter.lastCheckedAt,
    };
  }

  async summary(driverId: string): Promise<PlatformPresenceSummary> {
    const [presences, context] = await Promise.all([
      this.listStoredForDriver(driverId),
      this.resolveSuspensionContext(driverId),
    ]);
    const adapterHealth = this.listAdapterHealthSafely();
    const adapterStatuses = presences.map((presence) =>
      this.mapAdapterStatus(presence.platformCode, adapterHealth),
    );
    return {
      driverId,
      presences: presences.map((presence, index) =>
        this.decoratePresenceRecord(
          presence,
          context,
          adapterStatuses[index],
        ),
      ),
      adapterStatuses,
      // Drivers read this summary in the app; storage and endpoint details
      // are not theirs to act on. The field stays for contract stability.
      notes: [],
    };
  }

  // Non-driver view of the summary (ops/system/platform): excludes unbound
  // offline leftovers (e.g. post-unbind rows whose accountId was cleared),
  // so ops fallback logic checking `presences.length` never mistakes an
  // unbound driver for having an active external binding.
  async summaryForNonDriver(
    driverId: string,
  ): Promise<PlatformPresenceSummary> {
    const base = await this.summary(driverId);
    const filteredPresences = base.presences.filter(
      (presence) =>
        this.hasBoundAccount(presence) || presence.status !== "offline",
    );
    const activeCodes = new Set(
      filteredPresences.map((presence) => presence.platformCode),
    );
    return {
      ...base,
      presences: filteredPresences,
      adapterStatuses: (base.adapterStatuses ?? []).filter((status) =>
        activeCodes.has(status.platformCode),
      ),
    };
  }

  // Driver-facing view of the summary: also lists platforms the driver has
  // never touched but could bind to, as a "not_bound" card, so the Driver
  // App can offer the action instead of only ever showing rows the driver
  // already has presence data for. `summary()` itself stays exactly "what
  // is on file" for other/internal callers.
  async summaryWithBindableCatalog(
    driverId: string,
  ): Promise<PlatformPresenceSummary> {
    const base = await this.summary(driverId);
    const existingCodes = new Set(base.presences.map((p) => p.platformCode));
    const missingCodes = this.bindableAdapterPlatformCodes().filter(
      (code) => !existingCodes.has(code),
    );
    if (missingCodes.length === 0) {
      return base;
    }

    const adapterHealth = this.listAdapterHealthSafely();
    return {
      ...base,
      presences: [
        ...base.presences,
        ...missingCodes.map((code) => this.buildNotBoundRecord(driverId, code)),
      ],
      adapterStatuses: [
        ...(base.adapterStatuses ?? []),
        ...missingCodes.map((code) => this.mapAdapterStatus(code, adapterHealth)),
      ],
    };
  }
}
