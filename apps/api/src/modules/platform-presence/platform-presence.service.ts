import { randomUUID } from "node:crypto";
import {
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  type OnModuleInit,
  Optional,
  forwardRef,
} from "@nestjs/common";
import type {
  AdapterHealthRecord,
  DriverMatchingSuppression,
  PlatformEligibility,
  PlatformBindingState,
  PlatformCode,
  PlatformPresenceAdapterStatusRecord,
  PlatformPresenceDispatchBlock,
  PlatformPresenceRecord,
  PlatformPresenceSummary,
  ResourceActionDescriptor,
} from "@drts/contracts";
import { PLATFORM_CODE_REGISTRY } from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import { buildUiRefreshMetadata } from "../../common/ui-read-model";
import {
  deriveDriverOpsInstructions,
  doesMatchingSuppressionApply,
  isPersistedSuppressionActive,
  isPersistedSuppressionNotYetEffective,
  mapPersistedSuppressionToPublic,
  type MatchingSuppressionScopeTarget,
  type PersistedDriverMatchingSuppression,
} from "../incident/driver-ops-instruction";
import { DriverLeaveService } from "../driver-leave/driver-leave.service";
import { ForwarderService } from "../forwarder/forwarder.service";
import {
  FORWARDER_SANDBOX_PLATFORM_CODE,
  SandboxAdapter,
} from "../forwarder/sandbox.adapter";
import { DriverReauthPushDispatcher } from "./driver-reauth-push.dispatcher";
import {
  PlatformPresenceRepository,
  type PresenceConcurrencyToken,
} from "./platform-presence.repository";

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
// PlatformPresenceRepository (`bindIfUnbound`, `updateStatusWhileBound`,
// `updateHeartbeatWhileBound`, `unbindBoundAccount`) so stale writes can never
// resurrect an unbound row or overwrite unrelated columns from a stale snapshot.
const sharedMemoryMutationQueues = new WeakMap<
  Map<string, Map<string, PlatformPresenceRecord>>,
  Map<string, Promise<unknown>>
>();

const sharedMemoryTokens = new WeakMap<
  Map<string, Map<string, PlatformPresenceRecord>>,
  Map<string, PresenceConcurrencyToken>
>();

export const PLATFORM_PRESENCE_SELF_SERVICE_CONFIG =
  "PLATFORM_PRESENCE_SELF_SERVICE_CONFIG";

export interface PlatformPresenceSelfServiceConfig {
  driverSelfServiceBinding?: Partial<Record<PlatformCode, boolean>>;
}

@Injectable()
export class PlatformPresenceService implements OnModuleInit {
  private readonly logger = new Logger(PlatformPresenceService.name);

  // in-memory fallback storage: driverId -> platformCode -> record
  private memory: Map<string, Map<string, PlatformPresenceRecord>> = new Map();

  constructor(
    @Optional() private readonly repo?: PlatformPresenceRepository,
    @Optional()
    @Inject(forwardRef(() => ForwarderService))
    private readonly forwarderService?: ForwarderService,
    // Nest must resolve the leave authority in the application graph.
    private readonly driverLeaveService?: DriverLeaveService,
    @Optional() private readonly sandboxAdapter?: SandboxAdapter,
    @Optional()
    @Inject(PLATFORM_PRESENCE_SELF_SERVICE_CONFIG)
    private readonly selfServiceConfig?: PlatformPresenceSelfServiceConfig,
    @Optional()
    private readonly reauthPushDispatcher?: DriverReauthPushDispatcher,
  ) {
    this.registerForwarderPresenceProvider();
  }

  onModuleInit(): void {
    this.registerForwarderPresenceProvider();
  }

  private registerForwarderPresenceProvider(): void {
    if (
      this.forwarderService &&
      typeof this.forwarderService.registerPlatformPresenceProvider ===
        "function"
    ) {
      this.forwarderService.registerPlatformPresenceProvider(
        (driverId, platformCode, options) =>
          this.getDriverPlatformPresenceForForwarder(
            driverId,
            platformCode,
            options,
          ),
      );
    }
    if (
      this.forwarderService &&
      typeof this.forwarderService
        .registerPlatformPresenceSyncSnapshotProvider === "function"
    ) {
      this.forwarderService.registerPlatformPresenceSyncSnapshotProvider(
        (driverId, platformCode) =>
          this.getDriverPlatformPresenceSnapshotSync(driverId, platformCode),
      );
    }
  }

  private resolveSyncOnLeave(driverId: string): boolean | undefined {
    if (!this.driverLeaveService) {
      return false;
    }
    if (this.dbEnabled()) {
      return undefined;
    }
    const leaveRepo = (
      this.driverLeaveService as unknown as {
        repository?: {
          isDriverOnLeaveSync?: (
            targetDriverId: string,
            nowMs?: number,
          ) => boolean | undefined;
        };
      }
    ).repository;
    if (typeof leaveRepo?.isDriverOnLeaveSync === "function") {
      return leaveRepo.isDriverOnLeaveSync(driverId, Date.now());
    }
    return undefined;
  }

  getDriverPlatformPresenceSnapshotSync(
    driverId: string,
    platformCode: PlatformCode,
  ): PlatformPresenceRecord | null | undefined {
    if (this.dbEnabled()) {
      return undefined;
    }
    const syncOnLeave = this.resolveSyncOnLeave(driverId);
    const record = this.memory.get(driverId)?.get(platformCode);
    const adapterHealth = this.listAdapterHealthSafely();
    const adapterStatus = this.mapAdapterStatus(platformCode, adapterHealth);
    const decorated = !record
      ? this.requiresAccountBinding(platformCode)
        ? this.buildNotBoundRecord(driverId, platformCode, false)
        : null
      : this.decoratePresenceRecord(
          record,
          { onLeave: syncOnLeave ?? false, incidentHeld: false },
          adapterStatus,
          { canWrite: false },
        );
    if (syncOnLeave !== undefined) {
      return decorated;
    }
    return decorated !== null && !decorated.canReceiveOrders
      ? decorated
      : undefined;
  }

  async getDriverPlatformPresenceForForwarder(
    driverId: string,
    platformCode: PlatformCode,
    options?: {
      executor?: Pick<import("../../common/db").DatabaseService, "query">;
      lock?: boolean;
    },
  ): Promise<PlatformPresenceRecord | null> {
    const presences = await this.listStoredForDriver(
      driverId,
      options?.executor,
      options?.lock,
    );
    const context = await this.resolveSuspensionContext(
      driverId,
      undefined,
      options?.executor,
    );
    const record = !this.dbEnabled()
      ? this.memory.get(driverId)?.get(platformCode)
      : presences.find((item) => item.platformCode === platformCode);
    if (!record) {
      if (this.requiresAccountBinding(platformCode)) {
        return this.buildNotBoundRecord(driverId, platformCode, false);
      }
      return null;
    }
    const adapterHealth = this.listAdapterHealthSafely();
    const adapterStatus = this.mapAdapterStatus(
      record.platformCode,
      adapterHealth,
    );
    return this.decoratePresenceRecord(record, context, adapterStatus, {
      canWrite: false,
    });
  }

  private dbEnabled(): boolean {
    return this.repo?.isEnabled() ?? false;
  }

  private async listStoredForDriver(
    driverId: string,
    executor?: Pick<import("../../common/db").DatabaseService, "query">,
    lock = false,
  ): Promise<PlatformPresenceRecord[]> {
    const map = this.memory.get(driverId);
    const records = this.dbEnabled()
      ? await this.repo!.listByDriver(driverId, executor, lock)
      : map
        ? Array.from(map.values())
        : [];
    return records;
  }

  async listForDriver(driverId: string): Promise<PlatformPresenceRecord[]> {
    const records = await this.listStoredForDriver(driverId);
    const context = await this.resolveSuspensionContext(driverId);
    const nowMs = Date.now();
    const anyHeld = records.some((record) =>
      this.isIncidentHeldForPlatform(context, record.platformCode, nowMs),
    );
    if (!context.onLeave && !anyHeld) {
      // Return stored references directly when un-suppressed so existing
      // unit-test fixtures that inspect or adjust in-memory rows work as
      // expected without cloning.
      return records;
    }
    // Read-time overlay preserves the platform's own eligibility and restores
    // it when leave or incident hold ends, without writing a sticky flag.
    return records.map((record) =>
      (context.onLeave ||
        this.isIncidentHeldForPlatform(context, record.platformCode, nowMs)) &&
      (this.hasBoundAccount(record) || record.status !== "offline")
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

  private parseOptionalTokenExpiresAt(
    tokenExpiresAt: unknown,
    driverId: string,
    platformCode: PlatformCode,
  ): string | null {
    if (tokenExpiresAt === undefined || tokenExpiresAt === null) {
      return null;
    }
    const rejectInvalid = (): never => {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "INVALID_TOKEN_EXPIRES_AT",
        "tokenExpiresAt must be a valid ISO-8601 timestamp.",
        { driverId, platformCode, tokenExpiresAt },
      );
    };
    if (typeof tokenExpiresAt !== "string") {
      return rejectInvalid();
    }
    const trimmed = tokenExpiresAt.trim();
    const isoMatch =
      /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.exec(
        trimmed,
      );
    if (!isoMatch) {
      return rejectInvalid();
    }
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const checkDate = new Date(Date.UTC(year, month - 1, day));
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      checkDate.getUTCFullYear() !== year ||
      checkDate.getUTCMonth() !== month - 1 ||
      checkDate.getUTCDate() !== day
    ) {
      return rejectInvalid();
    }
    if (isoMatch[4] !== undefined) {
      const hour = Number(isoMatch[4]);
      const minute = Number(isoMatch[5]);
      const second = isoMatch[6] !== undefined ? Number(isoMatch[6]) : 0;
      if (hour > 23 || minute > 59 || second > 59) {
        return rejectInvalid();
      }
    }
    if (!Number.isFinite(Date.parse(trimmed))) {
      return rejectInvalid();
    }
    return trimmed;
  }

  private computeReauthRequired(tokenExpiresAt?: string | null): boolean {
    if (!tokenExpiresAt) return false;
    const expires = new Date(tokenExpiresAt).getTime();
    if (!Number.isFinite(expires)) return true;
    const now = Date.now();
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

  private getMemoryTokens(): Map<string, PresenceConcurrencyToken> {
    let tokens = sharedMemoryTokens.get(this.memory);
    if (!tokens) {
      tokens = new Map<string, PresenceConcurrencyToken>();
      sharedMemoryTokens.set(this.memory, tokens);
    }
    return tokens;
  }

  private getConcurrencyToken(
    record: PlatformPresenceRecord | undefined,
  ): PresenceConcurrencyToken | undefined {
    if (!record) return undefined;
    if (this.dbEnabled()) {
      return this.repo!.getConcurrencyToken(record);
    }
    const token = this.getMemoryTokens().get(
      `${record.driverId}:${record.platformCode}`,
    );
    return token ? { ...token } : { bindingEpoch: null, rowVersion: null };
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
    this.getMemoryTokens().set(`${record.driverId}:${record.platformCode}`, {
      bindingEpoch: randomUUID(),
      rowVersion: 1,
    });
    return record;
  }

  private async persistBoundStatusMutation(input: {
    driverId: string;
    platformCode: PlatformCode;
    expectedAccountId: string;
    expectedToken?: PresenceConcurrencyToken | undefined;
    status: "online" | "offline" | "busy";
    tokenExpiresAt?: string | undefined;
    reauthRequired?: boolean | undefined;
    rejectIfBusy?: boolean | undefined;
    nowIso: string;
  }): Promise<PlatformPresenceRecord | null> {
    const reauthCutoff = new Date(
      Date.now() + 72 * 60 * 60 * 1000,
    ).toISOString();
    if (this.dbEnabled()) {
      const saved = await this.repo!.updateStatusWhileBound({
        ...input,
        reauthCutoff,
      });
      if (saved) {
        this.reauthPushDispatcher?.dispatchIfStarted(saved, input.nowIso);
      }
      return saved;
    }
    const bucket = this.getMemoryBucket(input.driverId);
    const current = bucket.get(input.platformCode);
    if (current?.accountId?.trim() !== input.expectedAccountId) {
      return null;
    }
    const tokens = this.getMemoryTokens();
    const tokenKey = `${input.driverId}:${input.platformCode}`;
    const currentToken = tokens.get(tokenKey) ?? {
      bindingEpoch: null,
      rowVersion: null,
    };
    if (
      input.expectedToken &&
      currentToken.bindingEpoch !== input.expectedToken.bindingEpoch
    ) {
      return null;
    }
    if (input.rejectIfBusy && current.status === "busy") {
      return null;
    }

    let updated: PlatformPresenceRecord;
    if (input.status === "online") {
      const nextTokenExpiresAt =
        input.tokenExpiresAt !== undefined
          ? input.tokenExpiresAt
          : current.tokenExpiresAt;
      const nextReauthRequired =
        input.tokenExpiresAt !== undefined
          ? Boolean(input.reauthRequired)
          : this.computeEffectiveReauthRequired({
              reauthRequired: current.reauthRequired,
              tokenExpiresAt: nextTokenExpiresAt,
            });
      updated = {
        ...current,
        status: "online",
        tokenExpiresAt: nextTokenExpiresAt,
        reauthRequired: nextReauthRequired,
        lastOnlineAt: input.nowIso,
        lastHeartbeatAt: input.nowIso,
        updatedAt: input.nowIso,
      };
    } else if (input.status === "offline") {
      updated = {
        ...current,
        status: "offline",
        reauthRequired: this.computeEffectiveReauthRequired({
          reauthRequired: current.reauthRequired,
          tokenExpiresAt: current.tokenExpiresAt,
        }),
        lastOfflineAt: input.nowIso,
        updatedAt: input.nowIso,
      };
    } else {
      updated = {
        ...current,
        status: "busy",
        reauthRequired: this.computeEffectiveReauthRequired({
          reauthRequired: current.reauthRequired,
          tokenExpiresAt: current.tokenExpiresAt,
        }),
        lastOnlineAt: current.lastOnlineAt ?? input.nowIso,
        lastHeartbeatAt: input.nowIso,
        updatedAt: input.nowIso,
      };
    }

    bucket.set(input.platformCode, updated);
    tokens.set(tokenKey, {
      bindingEpoch: currentToken.bindingEpoch,
      rowVersion: (currentToken.rowVersion ?? 0) + 1,
    });
    return updated;
  }

  private async persistBoundHeartbeat(input: {
    existing: PlatformPresenceRecord;
    expectedAccountId: string;
    expectedToken?: PresenceConcurrencyToken | undefined;
    heartbeatAt: string;
    reauthRequired: boolean;
  }): Promise<PlatformPresenceRecord | null> {
    if (this.dbEnabled()) {
      const saved = await this.repo!.updateHeartbeatWhileBound({
        driverId: input.existing.driverId,
        platformCode: input.existing.platformCode,
        expectedAccountId: input.expectedAccountId,
        expectedToken: input.expectedToken,
        heartbeatAt: input.heartbeatAt,
        reauthRequired: input.reauthRequired,
      });
      if (saved) {
        this.reauthPushDispatcher?.dispatchIfStarted(saved, input.heartbeatAt);
      }
      return saved;
    }
    const bucket = this.getMemoryBucket(input.existing.driverId);
    const current = bucket.get(input.existing.platformCode);
    if (current?.accountId?.trim() !== input.expectedAccountId) {
      return null;
    }
    const tokens = this.getMemoryTokens();
    const tokenKey = `${input.existing.driverId}:${input.existing.platformCode}`;
    const currentToken = tokens.get(tokenKey) ?? {
      bindingEpoch: null,
      rowVersion: null,
    };
    if (
      input.expectedToken &&
      (currentToken.bindingEpoch !== input.expectedToken.bindingEpoch ||
        currentToken.rowVersion !== input.expectedToken.rowVersion)
    ) {
      return null;
    }
    const updated: PlatformPresenceRecord = {
      ...current,
      reauthRequired: current.reauthRequired || input.reauthRequired,
      lastHeartbeatAt: input.heartbeatAt,
      updatedAt: input.heartbeatAt,
    };
    bucket.set(input.existing.platformCode, updated);
    tokens.set(tokenKey, {
      bindingEpoch: currentToken.bindingEpoch,
      rowVersion: (currentToken.rowVersion ?? 0) + 1,
    });
    return updated;
  }

  private async persistUnbindMutation(
    record: PlatformPresenceRecord,
    expectedAccountId: string,
    expectedToken?: PresenceConcurrencyToken,
    options?: { rejectIfBusy?: boolean | undefined },
  ): Promise<PlatformPresenceRecord | null> {
    if (this.dbEnabled()) {
      return this.repo!.unbindBoundAccount(
        record,
        expectedAccountId,
        expectedToken,
        options,
      );
    }
    const bucket = this.getMemoryBucket(record.driverId);
    const current = bucket.get(record.platformCode);
    if (current?.accountId?.trim() !== expectedAccountId) {
      return null;
    }
    const tokens = this.getMemoryTokens();
    const tokenKey = `${record.driverId}:${record.platformCode}`;
    const currentToken = tokens.get(tokenKey) ?? {
      bindingEpoch: null,
      rowVersion: null,
    };
    if (
      expectedToken &&
      currentToken.bindingEpoch !== expectedToken.bindingEpoch
    ) {
      return null;
    }
    if (options?.rejectIfBusy && current.status === "busy") {
      return null;
    }
    bucket.set(record.platformCode, record);
    tokens.set(tokenKey, { bindingEpoch: null, rowVersion: 0 });
    return record;
  }

  // Whole-row overwrite for rows without an account. Rows with one must use the
  // conditional mutations above, which also detect a new re-auth requirement.
  private async persistUnboundLegacyMutation(
    record: PlatformPresenceRecord,
  ): Promise<PlatformPresenceRecord> {
    if (this.dbEnabled()) {
      return this.repo!.upsert(record);
    }
    this.getMemoryBucket(record.driverId).set(record.platformCode, record);
    return record;
  }

  // Platforms with a confirmed bind/unbind flow (currently only an injected
  // forwarder sandbox with self-service binding enabled); other platform codes
  // have no adapter wired for account confirmation yet.
  private isDriverSelfServiceBindingEnabled(
    platformCode: PlatformCode,
  ): boolean {
    if (!this.resolveBindableAdapter(platformCode)) {
      return false;
    }
    return (
      this.selfServiceConfig?.driverSelfServiceBinding?.[platformCode] !== false
    );
  }

  private bindableAdapterPlatformCodes(): PlatformCode[] {
    return this.sandboxAdapter &&
      this.isDriverSelfServiceBindingEnabled(this.sandboxAdapter.platformCode)
      ? [this.sandboxAdapter.platformCode]
      : [];
  }

  private requiresAccountBinding(platformCode: PlatformCode): boolean {
    return (
      platformCode === FORWARDER_SANDBOX_PLATFORM_CODE ||
      this.sandboxAdapter?.platformCode === platformCode
    );
  }

  private resolveBindableAdapter(
    platformCode: PlatformCode,
  ): SandboxAdapter | null {
    return this.sandboxAdapter &&
      this.sandboxAdapter.platformCode === platformCode
      ? this.sandboxAdapter
      : null;
  }

  private assertDriverSelfServiceAllowed(
    driverId: string,
    platformCode: PlatformCode,
  ): SandboxAdapter {
    const adapter = this.resolveBindableAdapter(platformCode);
    if (!adapter) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "PLATFORM_BINDING_UNSUPPORTED",
        `Self-service binding and presence control is not available for platform ${platformCode}.`,
        { driverId, platformCode },
      );
    }
    if (!this.isDriverSelfServiceBindingEnabled(platformCode)) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "PLATFORM_SELF_SERVICE_DISABLED",
        `Driver self-service control is disabled for platform ${platformCode}.`,
        { driverId, platformCode },
      );
    }
    return adapter;
  }

  private assertExpectedBinding(
    driverId: string,
    platformCode: PlatformCode,
    existingAccountId: string,
    existingToken: PresenceConcurrencyToken | undefined,
    expected?: {
      expectedAccountId?: string | null | undefined;
      expectedBindingEpoch?: string | null | undefined;
      requireConfirmation?: boolean | undefined;
    },
  ): void {
    if (expected?.requireConfirmation) {
      const hasAccountId =
        typeof expected.expectedAccountId === "string" &&
        expected.expectedAccountId.trim().length > 0;
      if (!hasAccountId) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "PLATFORM_BINDING_CONFIRMATION_REQUIRED",
          `Confirm the currently bound ${platformCode} account before continuing.`,
          { driverId, platformCode, missingField: "expectedAccountId" },
        );
      }
      if (expected.expectedBindingEpoch === undefined) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "PLATFORM_BINDING_CONFIRMATION_REQUIRED",
          `Confirm the current ${platformCode} binding session before continuing.`,
          { driverId, platformCode, missingField: "expectedBindingEpoch" },
        );
      }
      if (
        expected.expectedBindingEpoch !== null &&
        (typeof expected.expectedBindingEpoch !== "string" ||
          expected.expectedBindingEpoch.trim().length === 0)
      ) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "PLATFORM_BINDING_CONFIRMATION_REQUIRED",
          `Confirm the current ${platformCode} binding session before continuing.`,
          { driverId, platformCode, missingField: "expectedBindingEpoch" },
        );
      }
    }
    if (expected?.expectedAccountId !== undefined) {
      const targetAccountId =
        typeof expected.expectedAccountId === "string"
          ? expected.expectedAccountId.trim()
          : "";
      if (!targetAccountId || existingAccountId !== targetAccountId) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "PLATFORM_BINDING_CHANGED",
          `The bound ${platformCode} account has changed. Reload and confirm the current account before continuing.`,
          {
            driverId,
            platformCode,
            expectedAccountId: targetAccountId || null,
            currentAccountId: existingAccountId,
            expectedBindingEpoch: expected.expectedBindingEpoch ?? null,
            currentBindingEpoch: existingToken?.bindingEpoch ?? null,
          },
        );
      }
    }
    if (expected?.expectedBindingEpoch !== undefined) {
      const targetEpoch =
        expected.expectedBindingEpoch === null
          ? null
          : typeof expected.expectedBindingEpoch === "string"
            ? expected.expectedBindingEpoch.trim()
            : "";
      const currentEpoch = existingToken?.bindingEpoch ?? null;
      if (targetEpoch !== currentEpoch) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "PLATFORM_BINDING_CHANGED",
          `The bound ${platformCode} session has changed. Reload and confirm the current account before continuing.`,
          {
            driverId,
            platformCode,
            expectedAccountId: expected.expectedAccountId ?? null,
            currentAccountId: existingAccountId,
            expectedBindingEpoch: targetEpoch,
            currentBindingEpoch: currentEpoch,
          },
        );
      }
    }
  }

  private maskAccountId(accountId: string | null | undefined): string | null {
    const trimmed = accountId?.trim();
    if (!trimmed) {
      return null;
    }
    if (trimmed.length <= 2) {
      return "••";
    }
    if (trimmed.length <= 6) {
      return `${trimmed.slice(0, 1)}•••${trimmed.slice(-2)}`;
    }
    return `${trimmed.slice(0, 2)}••••${trimmed.slice(-4)}`;
  }

  private async throwBindingConflictAfterFailedWrite(
    driverId: string,
    platformCode: PlatformCode,
    notBoundMessage: string,
    context?: {
      expectedAccountId?: string | null | undefined;
      expectedBindingEpoch?: string | null | undefined;
      rejectIfBusy?: boolean | undefined;
      busyMessage?: string | undefined;
    },
  ): Promise<never> {
    const latest = (await this.listStoredForDriver(driverId)).find(
      (r) => r.platformCode === platformCode,
    );
    const latestAccountId = latest?.accountId?.trim() || null;
    if (latestAccountId) {
      const latestEpoch =
        this.getConcurrencyToken(latest)?.bindingEpoch ?? null;
      if (
        context?.rejectIfBusy &&
        latest?.status === "busy" &&
        latestAccountId === context.expectedAccountId &&
        latestEpoch === (context.expectedBindingEpoch ?? null)
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "PLATFORM_DRIVER_BUSY",
          context.busyMessage ??
            `Platform ${platformCode} cannot change status while a trip is active.`,
          {
            driverId,
            platformCode,
            currentAccountId: latestAccountId,
            currentBindingEpoch: latestEpoch,
          },
        );
      }
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "PLATFORM_BINDING_CHANGED",
        `The bound ${platformCode} account has changed. Reload and confirm the current account before continuing.`,
        {
          driverId,
          platformCode,
          currentAccountId: latestAccountId,
          currentBindingEpoch: latestEpoch,
        },
      );
    }
    return this.throwNotBound(driverId, platformCode, notBoundMessage);
  }

  async setOnline(
    driverId: string,
    platformCode: PlatformCode,
    tokenExpiresAt?: string | null,
    options?: {
      expectedAccountId?: string | null | undefined;
      expectedBindingEpoch?: string | null | undefined;
      enforceDriverSelfService?: boolean | undefined;
    },
  ): Promise<PlatformPresenceRecord> {
    const providedTokenExpiresAt = this.parseOptionalTokenExpiresAt(
      tokenExpiresAt,
      driverId,
      platformCode,
    );
    return this.runExclusive(driverId, platformCode, async () => {
      if (options?.enforceDriverSelfService) {
        this.assertDriverSelfServiceAllowed(driverId, platformCode);
      }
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

      const existingToken = this.getConcurrencyToken(existing);
      if (existingAccountId) {
        this.assertExpectedBinding(
          driverId,
          platformCode,
          existingAccountId,
          existingToken,
          {
            ...(options ?? {}),
            requireConfirmation: Boolean(options?.enforceDriverSelfService),
          },
        );
      }
      const suspensionContext = await this.resolveSuspensionContext(driverId, {
        platformCode,
      });
      const adapterStatus = this.mapAdapterStatus(
        platformCode,
        this.listAdapterHealthSafely(),
      );
      if (options?.enforceDriverSelfService) {
        if (existing?.status === "busy") {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "PLATFORM_DRIVER_BUSY",
            `Platform ${platformCode} cannot go online while a trip is active.`,
            { driverId, platformCode },
          );
        }
        if (this.isIncidentHeldForPlatform(suspensionContext, platformCode)) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "PLATFORM_INCIDENT_HOLD",
            `Platform ${platformCode} cannot go online while an incident hold is active.`,
            { driverId, platformCode },
          );
        }
        if (suspensionContext.onLeave) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "PLATFORM_DRIVER_ON_LEAVE",
            `Platform ${platformCode} cannot go online while on leave.`,
            { driverId, platformCode },
          );
        }
        if (existing?.eligibility === "ineligible") {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "PLATFORM_DRIVER_INELIGIBLE",
            `Driver is not eligible to go online on ${platformCode}.`,
            { driverId, platformCode },
          );
        }
        if (
          adapterStatus.status === "degraded" ||
          adapterStatus.status === "down"
        ) {
          throw new ApiRequestError(
            HttpStatus.SERVICE_UNAVAILABLE,
            "PLATFORM_ADAPTER_UNAVAILABLE",
            `Platform ${platformCode} adapter is currently ${adapterStatus.status}.`,
            { driverId, platformCode, adapterStatus: adapterStatus.status },
          );
        }
        const renewsToken =
          providedTokenExpiresAt !== null &&
          !this.computeReauthRequired(providedTokenExpiresAt);
        if (
          existing?.status === "offline" &&
          this.computeEffectiveReauthRequired(existing) &&
          !renewsToken
        ) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "PLATFORM_REAUTH_REQUIRED",
            `Re-authenticate ${platformCode} before going online.`,
            { driverId, platformCode },
          );
        }
      }

      const nowIso = isoNow();
      let saved: PlatformPresenceRecord | null;
      if (existingAccountId) {
        saved = await this.persistBoundStatusMutation({
          driverId,
          platformCode,
          expectedAccountId: existingAccountId,
          expectedToken: existingToken,
          status: "online",
          ...(providedTokenExpiresAt !== null
            ? {
                tokenExpiresAt: providedTokenExpiresAt,
                reauthRequired: this.computeReauthRequired(
                  providedTokenExpiresAt,
                ),
              }
            : {}),
          ...(options?.enforceDriverSelfService ? { rejectIfBusy: true } : {}),
          nowIso,
        });
      } else {
        const nextTokenExpiresAt =
          providedTokenExpiresAt ?? existing?.tokenExpiresAt ?? null;
        const nextReauthRequired =
          providedTokenExpiresAt !== null
            ? this.computeReauthRequired(providedTokenExpiresAt)
            : this.computeEffectiveReauthRequired({
                reauthRequired: existing?.reauthRequired ?? false,
                tokenExpiresAt: nextTokenExpiresAt,
              });
        saved = await this.persistUnboundLegacyMutation({
          driverId,
          platformCode,
          accountId: existingAccountId,
          status: "online",
          eligibility:
            existing?.eligibility ?? ("eligible" as PlatformEligibility),
          tokenExpiresAt: nextTokenExpiresAt,
          reauthRequired: nextReauthRequired,
          lastOnlineAt: nowIso,
          lastOfflineAt: existing?.lastOfflineAt ?? null,
          lastHeartbeatAt: nowIso,
          updatedAt: nowIso,
        });
      }
      if (!saved) {
        return await this.throwBindingConflictAfterFailedWrite(
          driverId,
          platformCode,
          `Bind a ${platformCode} account before going online.`,
          {
            expectedAccountId: existingAccountId,
            expectedBindingEpoch: existingToken?.bindingEpoch ?? null,
            rejectIfBusy: Boolean(options?.enforceDriverSelfService),
            busyMessage: `Platform ${platformCode} cannot go online while a trip is active.`,
          },
        );
      }
      return this.attachBindingState(saved, suspensionContext, {
        canWrite: true,
      });
    });
  }

  async bindAccount(
    driverId: string,
    platformCode: PlatformCode,
    accountId: string | null,
    options?: {
      enforceDriverSelfService?: boolean;
    },
  ): Promise<PlatformPresenceRecord> {
    return this.runExclusive(driverId, platformCode, async () => {
      const adapter = options?.enforceDriverSelfService
        ? this.assertDriverSelfServiceAllowed(driverId, platformCode)
        : this.resolveBindableAdapter(platformCode);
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

      // Resolve suspension signals before mutating adapter or DB state so a
      // transient read failure never leaves a partial bind committed.
      const suspensionContext = await this.resolveSuspensionContext(driverId, {
        platformCode,
      });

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

      // Case 2: idempotent retry of the already-bound account never writes back
      // a stale snapshot; re-read the live row and return its current state.
      if (
        existingAccountId &&
        confirmed.accountId === existingAccountId &&
        existing
      ) {
        const latest = (await this.listStoredForDriver(driverId)).find(
          (r) => r.platformCode === platformCode,
        );
        const latestAccountId = latest?.accountId?.trim() || null;
        if (latest && latestAccountId === confirmed.accountId) {
          return this.attachBindingState(latest, suspensionContext, {
            canWrite: true,
          });
        }
        if (latestAccountId && latestAccountId !== confirmed.accountId) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "PLATFORM_ACCOUNT_ALREADY_BOUND",
            `Unbind ${platformCode} account ${latestAccountId} before binding a different account.`,
            {
              driverId,
              platformCode,
              existingAccountId: latestAccountId,
              requestedAccountId: confirmed.accountId,
            },
          );
        }
        // Concurrent unbind cleared the binding while this same-account retry
        // was in flight; never resurrect the unbound account via first-bind.
        this.throwNotBound(
          driverId,
          platformCode,
          `The ${platformCode} account was unbound before the bind retry completed.`,
        );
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
        return this.attachBindingState(bound, suspensionContext, {
          canWrite: true,
        });
      }

      const latest = (await this.listStoredForDriver(driverId)).find(
        (r) => r.platformCode === platformCode,
      );
      if (latest?.accountId?.trim() === confirmed.accountId) {
        return this.attachBindingState(latest, suspensionContext, {
          canWrite: true,
        });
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
    options?: {
      expectedAccountId?: string | null | undefined;
      expectedBindingEpoch?: string | null | undefined;
      reason?: string | null | undefined;
      enforceDriverSelfService?: boolean | undefined;
    },
  ): Promise<PlatformPresenceRecord> {
    return this.runExclusive(driverId, platformCode, async () => {
      // Reject exactly like bindAccount for a platform with no confirmed
      // adapter: a record can only have gotten a bound accountId through a
      // path this service controls (bindAccount, or a pre-existing legacy
      // row), and unbind must not be laxer than bind about which platforms
      // it will act on.
      const adapter = options?.enforceDriverSelfService
        ? this.assertDriverSelfServiceAllowed(driverId, platformCode)
        : this.resolveBindableAdapter(platformCode);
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
      const existingToken = this.getConcurrencyToken(existing);
      const existingAccountId = existing?.accountId?.trim();
      if (!existingAccountId) {
        this.throwNotBound(
          driverId,
          platformCode,
          `No ${platformCode} account is bound for this driver.`,
        );
      }

      this.assertExpectedBinding(
        driverId,
        platformCode,
        existingAccountId,
        existingToken,
        {
          ...(options ?? {}),
          requireConfirmation: Boolean(options?.enforceDriverSelfService),
        },
      );

      let trimmedReason: string | undefined;
      if (options?.enforceDriverSelfService || options?.reason !== undefined) {
        trimmedReason =
          typeof options?.reason === "string" ? options.reason.trim() : "";
        if (!trimmedReason) {
          throw new ApiRequestError(
            HttpStatus.BAD_REQUEST,
            "PLATFORM_UNBIND_REASON_REQUIRED",
            `A non-empty reason is required to unbind ${platformCode}.`,
            { driverId, platformCode },
          );
        }
      }
      if (options?.enforceDriverSelfService && existing?.status === "busy") {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "PLATFORM_DRIVER_BUSY",
          `Platform ${platformCode} cannot be unbound while a trip is active.`,
          { driverId, platformCode },
        );
      }

      // Resolve suspension signals before mutating adapter or DB state so a
      // transient read failure never leaves an unbind persisted while the
      // endpoint reports failure.
      const suspensionContext = await this.resolveSuspensionContext(driverId, {
        platformCode,
      });

      await adapter.unbindAccount({
        driverId,
        accountId: existingAccountId,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      });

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

      const saved = await this.persistUnbindMutation(
        record,
        existingAccountId,
        existingToken,
        options?.enforceDriverSelfService ? { rejectIfBusy: true } : undefined,
      );
      if (!saved) {
        return await this.throwBindingConflictAfterFailedWrite(
          driverId,
          platformCode,
          `No ${platformCode} account is bound for this driver.`,
          {
            expectedAccountId: existingAccountId,
            expectedBindingEpoch: existingToken?.bindingEpoch ?? null,
            rejectIfBusy: Boolean(options?.enforceDriverSelfService),
            busyMessage: `Platform ${platformCode} cannot be unbound while a trip is active.`,
          },
        );
      }
      return this.attachBindingState(saved, suspensionContext, {
        canWrite: true,
      });
    });
  }

  async setOffline(
    driverId: string,
    platformCode: PlatformCode,
    options?: {
      expectedAccountId?: string | null | undefined;
      expectedBindingEpoch?: string | null | undefined;
      enforceDriverSelfService?: boolean | undefined;
    },
  ): Promise<PlatformPresenceRecord> {
    return this.runExclusive(driverId, platformCode, async () => {
      if (options?.enforceDriverSelfService) {
        this.assertDriverSelfServiceAllowed(driverId, platformCode);
      }
      const existing = (await this.listStoredForDriver(driverId)).find(
        (r) => r.platformCode === platformCode,
      );
      const existingToken = this.getConcurrencyToken(existing);

      const requiresBinding = this.requiresAccountBinding(platformCode);
      const existingAccountId = existing?.accountId?.trim() || null;
      if (requiresBinding && !existingAccountId) {
        this.throwNotBound(
          driverId,
          platformCode,
          `Bind a ${platformCode} account before going offline.`,
        );
      }
      if (existingAccountId) {
        this.assertExpectedBinding(
          driverId,
          platformCode,
          existingAccountId,
          existingToken,
          {
            ...(options ?? {}),
            requireConfirmation: Boolean(options?.enforceDriverSelfService),
          },
        );
      }
      if (options?.enforceDriverSelfService && existing?.status === "busy") {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "PLATFORM_DRIVER_BUSY",
          `Platform ${platformCode} cannot go offline while a trip is active.`,
          { driverId, platformCode },
        );
      }

      const suspensionContext = await this.resolveSuspensionContext(driverId, {
        platformCode,
      });

      const nowIso = isoNow();
      const saved = existingAccountId
        ? await this.persistBoundStatusMutation({
            driverId,
            platformCode,
            expectedAccountId: existingAccountId,
            expectedToken: existingToken,
            status: "offline",
            ...(options?.enforceDriverSelfService
              ? { rejectIfBusy: true }
              : {}),
            nowIso,
          })
        : await this.persistUnboundLegacyMutation({
            driverId,
            platformCode,
            accountId: existingAccountId,
            status: "offline",
            eligibility:
              existing?.eligibility ?? ("eligible" as PlatformEligibility),
            tokenExpiresAt: existing?.tokenExpiresAt ?? null,
            reauthRequired: this.computeEffectiveReauthRequired({
              reauthRequired: existing?.reauthRequired ?? false,
              tokenExpiresAt: existing?.tokenExpiresAt ?? null,
            }),
            lastOnlineAt: existing?.lastOnlineAt ?? null,
            lastOfflineAt: nowIso,
            lastHeartbeatAt: existing?.lastHeartbeatAt ?? null,
            updatedAt: nowIso,
          });
      if (!saved) {
        return await this.throwBindingConflictAfterFailedWrite(
          driverId,
          platformCode,
          `Bind a ${platformCode} account before going offline.`,
          {
            expectedAccountId: existingAccountId,
            expectedBindingEpoch: existingToken?.bindingEpoch ?? null,
            rejectIfBusy: Boolean(options?.enforceDriverSelfService),
            busyMessage: `Platform ${platformCode} cannot go offline while a trip is active.`,
          },
        );
      }
      return this.attachBindingState(saved, suspensionContext, {
        canWrite: true,
      });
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
      const existingToken = this.getConcurrencyToken(existing);

      const requiresBinding = this.requiresAccountBinding(platformCode);
      const existingAccountId = existing?.accountId?.trim() || null;
      if (requiresBinding && !existingAccountId) {
        this.throwNotBound(
          driverId,
          platformCode,
          `Bind a ${platformCode} account before reporting busy status.`,
        );
      }

      const suspensionContext = await this.resolveSuspensionContext(driverId, {
        platformCode,
      });

      const nowIso = isoNow();
      const saved = existingAccountId
        ? await this.persistBoundStatusMutation({
            driverId,
            platformCode,
            expectedAccountId: existingAccountId,
            expectedToken: existingToken,
            status: "busy",
            nowIso,
          })
        : await this.persistUnboundLegacyMutation({
            driverId,
            platformCode,
            accountId: existingAccountId,
            status: "busy",
            eligibility:
              existing?.eligibility ?? ("eligible" as PlatformEligibility),
            tokenExpiresAt: existing?.tokenExpiresAt ?? null,
            reauthRequired: this.computeEffectiveReauthRequired({
              reauthRequired: existing?.reauthRequired ?? false,
              tokenExpiresAt: existing?.tokenExpiresAt ?? null,
            }),
            lastOnlineAt: existing?.lastOnlineAt ?? nowIso,
            lastOfflineAt: existing?.lastOfflineAt ?? null,
            lastHeartbeatAt: nowIso,
            updatedAt: nowIso,
          });
      if (!saved) {
        this.throwNotBound(
          driverId,
          platformCode,
          `Bind a ${platformCode} account before reporting busy status.`,
        );
      }
      return this.attachBindingState(saved, suspensionContext);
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

      const existingToken = this.getConcurrencyToken(existing);
      const suspensionContext = await this.resolveSuspensionContext(driverId, {
        platformCode,
      });
      const nowIso = isoNow();
      const effectiveReauth = this.computeEffectiveReauthRequired(existing);

      const saved = existingAccountId
        ? await this.persistBoundHeartbeat({
            existing,
            expectedAccountId: existingAccountId,
            expectedToken: existingToken,
            heartbeatAt: nowIso,
            reauthRequired: effectiveReauth,
          })
        : await this.persistUnboundLegacyMutation({
            ...existing,
            reauthRequired: effectiveReauth,
            lastHeartbeatAt: nowIso,
            updatedAt: nowIso,
          });
      if (!saved) {
        return null;
      }
      return this.attachBindingState(saved, suspensionContext);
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
  private isIncidentHeldForPlatform(
    context: {
      onLeave: boolean;
      incidentHeld: boolean;
      persistedSuppressions?:
        | readonly PersistedDriverMatchingSuppression[]
        | null;
    },
    platformCode?: PlatformCode | string | null,
    nowMs: number = Date.now(),
  ): boolean {
    if (
      context.persistedSuppressions !== undefined &&
      context.persistedSuppressions !== null &&
      context.persistedSuppressions.length > 0
    ) {
      return context.persistedSuppressions.some(
        (row) =>
          row.reasonCode.trim().toUpperCase() !== "DRIVER_ON_LEAVE" &&
          isPersistedSuppressionActive(row, nowMs) &&
          doesMatchingSuppressionApply(row, {
            platformCode: platformCode ?? null,
          }),
      );
    }
    return context.incidentHeld;
  }

  private async resolveSuspensionContext(
    driverId: string,
    target?: MatchingSuppressionScopeTarget,
    executor?: Pick<import("../../common/db").DatabaseService, "query">,
  ): Promise<{
    onLeave: boolean;
    incidentHeld: boolean;
    persistedSuppressions: readonly PersistedDriverMatchingSuppression[] | null;
  }> {
    const hasListFn =
      typeof this.repo?.listDriverMatchingSuppressions === "function";
    if (executor) {
      // Execute sequentially on a transactional PoolClient rather than
      // Promise.all to avoid concurrent query contention on one PG client.
      const onLeave =
        (await this.driverLeaveService?.isDriverOnLeave(driverId)) ?? false;
      const incidentHeld =
        (await this.repo?.hasActiveIncidentHold(driverId, target, executor)) ??
        false;
      const persistedSuppressions = hasListFn
        ? await this.repo!.listDriverMatchingSuppressions(driverId, executor)
        : null;
      return {
        onLeave: Boolean(onLeave),
        incidentHeld: Boolean(incidentHeld),
        persistedSuppressions: persistedSuppressions ?? null,
      };
    }
    const [onLeave, incidentHeld, persistedSuppressions] = await Promise.all([
      this.driverLeaveService?.isDriverOnLeave(driverId) ??
        Promise.resolve(false),
      this.repo?.hasActiveIncidentHold(driverId, target) ??
        Promise.resolve(false),
      hasListFn
        ? this.repo!.listDriverMatchingSuppressions(driverId)
        : Promise.resolve(null),
    ]);
    return {
      onLeave: Boolean(onLeave),
      incidentHeld: Boolean(incidentHeld),
      persistedSuppressions: persistedSuppressions ?? null,
    };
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
    if (
      adapterStatus?.status === "degraded" ||
      adapterStatus?.status === "down"
    ) {
      return "degraded";
    }
    return record.status === "offline" ? "bound_offline" : "bound_online";
  }

  private buildAvailableActions(input: {
    canWrite: boolean;
    isSelfService: boolean;
    hasAccount: boolean;
    status: PlatformPresenceRecord["status"];
    context: { onLeave: boolean; incidentHeld: boolean };
    effectiveEligibility: PlatformEligibility;
    effectiveReauthRequired: boolean;
    adapterStatus?: PlatformPresenceAdapterStatusRecord;
  }): ResourceActionDescriptor[] {
    if (!input.canWrite || !input.isSelfService) {
      return [];
    }
    if (!input.hasAccount) {
      return [{ action: "bind", enabled: true, riskLevel: "medium" }];
    }
    const actions: ResourceActionDescriptor[] = [];
    if (input.status === "offline") {
      let disabledReasonCode: string | undefined;
      if (input.context.incidentHeld) {
        disabledReasonCode = "INCIDENT_HOLD";
      } else if (input.context.onLeave) {
        disabledReasonCode = "DRIVER_ON_LEAVE";
      } else if (input.effectiveEligibility === "ineligible") {
        disabledReasonCode = "DRIVER_INELIGIBLE";
      } else if (input.effectiveReauthRequired) {
        disabledReasonCode = "REAUTH_REQUIRED";
      } else if (
        input.adapterStatus?.status === "degraded" ||
        input.adapterStatus?.status === "down"
      ) {
        disabledReasonCode = "ADAPTER_UNAVAILABLE";
      }
      actions.push({
        action: "go_online",
        enabled: !disabledReasonCode,
        ...(disabledReasonCode ? { disabledReasonCode } : {}),
        riskLevel: "medium",
      });
    } else if (input.status === "online") {
      actions.push({
        action: "go_offline",
        enabled: true,
        riskLevel: "medium",
      });
    } else if (input.status === "busy") {
      actions.push({
        action: "go_offline",
        enabled: false,
        disabledReasonCode: "DRIVER_BUSY",
        riskLevel: "medium",
      });
    }
    if (input.status === "busy") {
      actions.push({
        action: "unbind",
        enabled: false,
        disabledReasonCode: "DRIVER_BUSY",
        requiresReason: true,
        riskLevel: "high",
      });
    } else {
      actions.push({
        action: "unbind",
        enabled: true,
        requiresReason: true,
        riskLevel: "high",
      });
    }
    return actions;
  }

  private decoratePresenceRecord(
    record: PlatformPresenceRecord,
    context: {
      onLeave: boolean;
      incidentHeld: boolean;
      persistedSuppressions?:
        | readonly PersistedDriverMatchingSuppression[]
        | null;
    },
    adapterStatus?: PlatformPresenceAdapterStatusRecord,
    access?: { canWrite?: boolean },
  ): PlatformPresenceRecord {
    // Look up WeakMap concurrency token on the raw stored/mapped record before
    // spreading into a new object reference.
    const token = this.getConcurrencyToken(record);
    const hasAccount = this.hasBoundAccount(record);
    const isSelfService = this.isDriverSelfServiceBindingEnabled(
      record.platformCode,
    );
    const platformIncidentHeld = this.isIncidentHeldForPlatform(
      context,
      record.platformCode,
    );
    const platformContext = {
      onLeave: context.onLeave,
      incidentHeld: platformIncidentHeld,
    };
    const effectiveEligibility: PlatformEligibility =
      (platformContext.onLeave || platformContext.incidentHeld) &&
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
      platformContext,
      adapterStatus,
    );
    const canReceiveOrders =
      bindingState === "bound_online" &&
      record.status === "online" &&
      effectiveEligibility === "eligible" &&
      !effectiveReauthRequired &&
      adapterStatus?.status !== "degraded" &&
      adapterStatus?.status !== "down";
    const availableActions = this.buildAvailableActions({
      canWrite: Boolean(access?.canWrite),
      isSelfService,
      hasAccount,
      status: record.status,
      context: platformContext,
      effectiveEligibility,
      effectiveReauthRequired,
      ...(adapterStatus !== undefined ? { adapterStatus } : {}),
    });
    return {
      ...effectiveRecord,
      bindingState,
      canReceiveOrders,
      maskedAccountId: hasAccount ? this.maskAccountId(record.accountId) : null,
      bindingEpoch: hasAccount ? (token?.bindingEpoch ?? null) : null,
      driverSelfServiceBinding: isSelfService,
      availableActions,
    };
  }

  // Used by every mutating endpoint (bind/unbind/online/offline/busy/
  // heartbeat) to shape its response. Receiving the pre-resolved suspension
  // context from before the persistence write keeps mutation responses
  // consistent with the next GET while guaranteeing a suspension query failure
  // aborts before mutating adapter or database state.
  private attachBindingState(
    record: PlatformPresenceRecord,
    context: {
      onLeave: boolean;
      incidentHeld: boolean;
      persistedSuppressions?:
        | readonly PersistedDriverMatchingSuppression[]
        | null;
    },
    access?: { canWrite?: boolean },
  ): PlatformPresenceRecord {
    const adapterStatus = this.mapAdapterStatus(
      record.platformCode,
      this.listAdapterHealthSafely(),
    );
    return this.decoratePresenceRecord(record, context, adapterStatus, access);
  }

  private buildNotBoundRecord(
    driverId: string,
    platformCode: PlatformCode,
    canWrite = false,
  ): PlatformPresenceRecord {
    const isSelfService = this.isDriverSelfServiceBindingEnabled(platformCode);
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
      maskedAccountId: null,
      bindingEpoch: null,
      driverSelfServiceBinding: isSelfService,
      availableActions:
        canWrite && isSelfService
          ? [{ action: "bind", enabled: true, riskLevel: "medium" }]
          : [],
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

  private resolveDispatchBlockingPresenceFromRecords(
    recordsInput: PlatformPresenceRecord[],
    now: Date = new Date(),
  ): PlatformPresenceDispatchBlock | null {
    const allRecords = recordsInput.filter(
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

  // Used only at the synchronous no-DB acceptance transition. Never
  // authorize from the fallback map when the shared store is enabled.
  isDispatchAvailableInMemory(driverId: string): boolean {
    return (
      !this.dbEnabled() &&
      !this.resolveDispatchBlockingPresenceFromRecords(
        Array.from(this.memory.get(driverId)?.values() ?? []),
      )
    );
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
    return this.resolveDispatchBlockingPresenceFromRecords(
      await this.listForDriver(driverId),
      now,
    );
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

  private buildMatchingSuppressions(
    persisted: readonly PersistedDriverMatchingSuppression[],
    audience: "driver" | "ops",
    nowIso: string,
  ): DriverMatchingSuppression[] {
    const nowMs = Date.parse(nowIso);
    const effectiveNowMs = Number.isNaN(nowMs) ? Date.now() : nowMs;
    return persisted
      .filter(
        (row) => !isPersistedSuppressionNotYetEffective(row, effectiveNowMs),
      )
      .map((row) =>
        mapPersistedSuppressionToPublic(row, {
          audience,
          nowMs: effectiveNowMs,
        }),
      );
  }

  private buildPresenceRefreshMetadata(
    presences: readonly PlatformPresenceRecord[],
    adapterStatuses: readonly PlatformPresenceAdapterStatusRecord[],
    nowIso: string,
  ) {
    const anyDegraded = adapterStatuses.some(
      (item) => item.status === "degraded" || item.status === "down",
    );
    const activeExternal = presences.filter(
      (item) => this.hasBoundAccount(item) || item.status === "busy",
    );
    const sandboxOnly =
      activeExternal.length > 0 &&
      activeExternal.every(
        (item) => item.platformCode === FORWARDER_SANDBOX_PLATFORM_CODE,
      );
    return buildUiRefreshMetadata({
      generatedAt: nowIso,
      staleAfterMs: 15_000,
      dataFreshness: anyDegraded ? "degraded" : "fresh",
      source: sandboxOnly ? "sandbox" : "live",
    });
  }

  async summary(
    driverId: string,
    options?: { canWrite?: boolean; audience?: "driver" | "ops" },
  ): Promise<PlatformPresenceSummary> {
    const canWrite = Boolean(options?.canWrite);
    const audience = options?.audience ?? "driver";
    const nowIso = isoNow();
    const nowMs = Date.parse(nowIso);
    const [presences, context] = await Promise.all([
      this.listStoredForDriver(driverId),
      this.resolveSuspensionContext(driverId),
    ]);
    const persistedSuppressions = context.persistedSuppressions ?? [];
    const adapterHealth = this.listAdapterHealthSafely();
    const adapterStatuses = presences.map((presence) =>
      this.mapAdapterStatus(presence.platformCode, adapterHealth),
    );
    const ownedDispatchBlock =
      this.resolveDispatchBlockingPresenceFromRecords(presences);
    const decoratedPresences = presences.map((presence, index) =>
      this.decoratePresenceRecord(presence, context, adapterStatuses[index], {
        canWrite,
      }),
    );
    const matchingSuppressions = this.buildMatchingSuppressions(
      persistedSuppressions,
      audience,
      nowIso,
    );
    const opsInstructions = deriveDriverOpsInstructions({
      driverId,
      suppressions: matchingSuppressions,
      presences: decoratedPresences,
      adapterStatuses,
      audience,
      nowIso,
    });
    const globalIncidentHeld = this.isIncidentHeldForPlatform(
      context,
      null,
      Number.isNaN(nowMs) ? Date.now() : nowMs,
    );
    return {
      driverId,
      presences: decoratedPresences,
      driverSuppression: {
        incidentHeld: globalIncidentHeld,
        onLeave: context.onLeave,
      },
      ownedDispatchBlock,
      adapterStatuses,
      matchingSuppressions,
      opsInstructions,
      refresh: this.buildPresenceRefreshMetadata(
        decoratedPresences,
        adapterStatuses,
        nowIso,
      ),
      // Drivers read this summary in the app; storage and endpoint details
      // are not theirs to act on. The field stays for contract stability.
      notes: [],
    };
  }

  // Non-driver view of the summary (ops/system/platform): excludes unbound
  // offline and legacy unbound online leftovers, preserving only real bound
  // accounts and active busy reports so ops fallback logic checking
  // `presences.length` never mistakes an unbound driver for having an active
  // external binding.
  async summaryForNonDriver(
    driverId: string,
  ): Promise<PlatformPresenceSummary> {
    const base = await this.summary(driverId, {
      canWrite: false,
      audience: "ops",
    });
    const filteredPresences = base.presences.filter(
      (presence) =>
        this.hasBoundAccount(presence) || presence.status === "busy",
    );
    const activeCodes = new Set(
      filteredPresences.map((presence) => presence.platformCode),
    );
    const filteredAdapterStatuses = (base.adapterStatuses ?? []).filter(
      (status) => activeCodes.has(status.platformCode),
    );
    const nowIso = base.refresh?.generatedAt ?? isoNow();
    return {
      ...base,
      presences: filteredPresences,
      adapterStatuses: filteredAdapterStatuses,
      opsInstructions: deriveDriverOpsInstructions({
        driverId,
        suppressions: base.matchingSuppressions ?? [],
        presences: filteredPresences,
        adapterStatuses: filteredAdapterStatuses,
        audience: "ops",
        nowIso,
      }),
      refresh: this.buildPresenceRefreshMetadata(
        filteredPresences,
        filteredAdapterStatuses,
        nowIso,
      ),
    };
  }

  // Driver-facing view of the summary: keeps `presences` strictly to real
  // bound/busy presences so availability consumers (Shift, Onboarding, Home)
  // never treat synthetic or post-unbind `not_bound` rows as pending/ineligible
  // platforms, while advertising bindable self-service platforms via
  // `bindablePlatforms`. Legacy unbound online/offline rows are excluded from
  // `bindablePlatforms` too so the driver receives a clean `not_bound` entry.
  async summaryWithBindableCatalog(
    driverId: string,
    options?: { canWrite?: boolean },
  ): Promise<PlatformPresenceSummary> {
    const canWrite = options?.canWrite ?? true;
    const base = await this.summary(driverId, { canWrite, audience: "driver" });
    const realPresences = base.presences.filter(
      (presence) =>
        this.hasBoundAccount(presence) || presence.status === "busy",
    );
    const bindableCodes = canWrite ? this.bindableAdapterPlatformCodes() : [];
    const bindablePlatforms = bindableCodes.map(
      (code) =>
        realPresences.find((presence) => presence.platformCode === code) ??
        this.buildNotBoundRecord(driverId, code, canWrite),
    );

    const visibleCodes = new Set([
      ...realPresences.map((presence) => presence.platformCode),
      ...bindableCodes,
    ]);
    const existingStatusMap = new Map(
      (base.adapterStatuses ?? []).map((status) => [
        status.platformCode,
        status,
      ]),
    );
    const adapterHealth = this.listAdapterHealthSafely();
    const adapterStatuses: PlatformPresenceAdapterStatusRecord[] = [];
    for (const code of visibleCodes) {
      adapterStatuses.push(
        existingStatusMap.get(code) ??
          this.mapAdapterStatus(code, adapterHealth),
      );
    }

    const nowIso = base.refresh?.generatedAt ?? isoNow();
    return {
      ...base,
      presences: realPresences,
      bindablePlatforms,
      adapterStatuses,
      opsInstructions: deriveDriverOpsInstructions({
        driverId,
        suppressions: base.matchingSuppressions ?? [],
        presences: realPresences,
        adapterStatuses,
        audience: "driver",
        nowIso,
      }),
      refresh: this.buildPresenceRefreshMetadata(
        realPresences,
        adapterStatuses,
        nowIso,
      ),
    };
  }
}
