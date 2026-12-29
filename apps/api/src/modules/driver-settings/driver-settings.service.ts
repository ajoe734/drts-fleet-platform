import { randomUUID } from "node:crypto";
import { HttpStatus, Injectable, OnModuleInit, Optional } from "@nestjs/common";

import type {
  AuditLogRecord,
  DriverSettings,
  UpdateDriverSettingsCommand,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import type { DatabaseService } from "../../common/db";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import { DriverSettingsRepository } from "./driver-settings.repository";

type DriverTaskNotice = Parameters<
  AuditNotificationService["recordNotification"]
>[0] & {
  channel: "driver_task";
};
type DriverTaskSink = AuditNotificationService & {
  deliverDriverTaskNotice?: (
    driverId: string,
    input: DriverTaskNotice,
  ) => void | Promise<void>;
};

// Both producers already know the driver. Keep the synchronous audit API for
// other channels and for callers without a settings service.
export function recordDriverTaskNotification(
  audit: DriverTaskSink,
  driverId: string,
  input: DriverTaskNotice,
): void | Promise<void> {
  if (audit.deliverDriverTaskNotice) {
    return audit.deliverDriverTaskNotice(driverId, input);
  }
  audit.recordNotification(input);
}

@Injectable()
export class DriverSettingsService implements OnModuleInit {
  private settings: DriverSettings[] = [];
  private readonly settingsWrites = new Map<string, Promise<void>>();

  constructor(
    private readonly auditNotificationService: AuditNotificationService,
    @Optional() private readonly repository?: DriverSettingsRepository,
  ) {
    if (this.auditNotificationService) {
      this.attachNotificationInterception();
    }
  }

  async onModuleInit() {
    if (!this.repository) return;
    try {
      const data = await this.repository.loadAll();
      if (data.length === 0) return;
      const deduplicated = new Map<string, DriverSettings>();
      for (const item of data) {
        if (!deduplicated.has(item.driverId)) {
          deduplicated.set(item.driverId, this.clone(item));
        }
      }
      this.settings = [...deduplicated.values()];
    } catch (error) {
      this.repository.reportPersistenceFailure(error, "module init");
    }
  }

  private ownedAutoAcceptAllowed() {
    return process.env.DRTS_OWNED_AUTO_ACCEPT_ALLOWED === "true";
  }

  // Dispatch decisions must observe writes made by any instance. Do not
  // substitute a stale local opt-in when the authoritative read fails.
  async readForDispatch(
    driverIds: string[],
    tx?: Pick<DatabaseService, "query">,
  ) {
    const records = this.repository?.isEnabled()
      ? await this.repository.readForDispatch(driverIds, tx)
      : driverIds.map((id) => this.getSettings(id));
    return new Map(
      records.map((record) => [record.driverId, this.clone(record)]),
    );
  }

  getSettings(driverId: string) {
    const existing = this.settings.find((s) => s.driverId === driverId);
    if (existing) return this.clone(existing);

    return this.defaultSettings(driverId);
  }

  // GET and dispatch share the authoritative row and owner check. An absent
  // row means defaults. A failed read must not expose a stale cached choice.
  readForDriver(driverId: string) {
    if (!this.repository?.isEnabled()) return this.getSettings(driverId);
    return this.readForDispatch([driverId]).then(
      (records) => records.get(driverId) ?? this.defaultSettings(driverId),
    );
  }

  private defaultSettings(driverId: string) {
    const defaults: DriverSettings = {
      driverId,
      language: "zh-TW",
      notificationsEnabled: true,
      autoAcceptEnabled: false,
      maxAcceptRadius: null,
      preferredAreas: [],
      updatedAt: new Date().toISOString(),
    };
    return this.clone(defaults);
  }

  updateSettings(
    driverId: string,
    command: UpdateDriverSettingsCommand,
    requestId?: string,
  ): Promise<DriverSettings> {
    return this.enqueueSettingsWrite(driverId, async () => {
      const preferences = command.autoAcceptByPlatform;
      if (preferences !== undefined) {
        if (
          !preferences ||
          typeof preferences !== "object" ||
          Array.isArray(preferences) ||
          Object.keys(preferences).some((key) => key !== "owned") ||
          typeof preferences.owned !== "boolean"
        ) {
          throw new ApiRequestError(
            HttpStatus.BAD_REQUEST,
            "INVALID_AUTO_ACCEPT_PLATFORM",
            "Expected a boolean preference for owned dispatch.",
          );
        }
        if (preferences.owned && !this.ownedAutoAcceptAllowed()) {
          throw new ApiRequestError(
            HttpStatus.FORBIDDEN,
            "AUTO_ACCEPT_NOT_ALLOWED",
            "Automatic acceptance is disabled for owned dispatch.",
          );
        }
      }
      if (
        command.maxAcceptRadius != null &&
        (!Number.isInteger(command.maxAcceptRadius) ||
          command.maxAcceptRadius < 1 ||
          command.maxAcceptRadius > 200)
      ) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "INVALID_ACCEPT_RADIUS",
          "Radius must be between 1 and 200 kilometres.",
        );
      }
      const existing = this.getSettings(driverId);
      delete existing.autoAcceptAllowed;
      const now = new Date().toISOString();

      const updated: DriverSettings = {
        ...existing,
        ...(command.language !== undefined && { language: command.language }),
        ...(command.notificationsEnabled !== undefined && {
          notificationsEnabled: command.notificationsEnabled,
        }),
        ...(command.autoAcceptEnabled !== undefined && {
          autoAcceptEnabled: command.autoAcceptEnabled,
        }),
        ...(preferences && {
          autoAcceptByPlatform: { owned: preferences.owned === true },
        }),
        ...(command.maxAcceptRadius !== undefined && {
          maxAcceptRadius: command.maxAcceptRadius,
        }),
        ...(command.preferredAreas !== undefined && {
          preferredAreas: [...command.preferredAreas],
        }),
        updatedAt: now,
      };

      const committed = this.repository?.isEnabled()
        ? await this.persist(updated, command)
        : undefined;

      // Replace or add only after authoritative persistence ACK (or immediately in no-DB mode)
      const stored = this.clone(committed ?? updated);
      const idx = this.settings.findIndex((s) => s.driverId === driverId);
      if (idx >= 0) {
        this.settings[idx] = stored;
      } else {
        this.settings.push(stored);
      }

      this.recordAudit(
        {
          actorId: driverId,
          actorType: "system",
          tenantId: null,
          moduleName: "driver-settings",
          actionName: "update_driver_settings",
          resourceType: "driver_settings",
          resourceId: driverId,
          newValuesSummary: command as Record<string, unknown>,
        },
        requestId,
      );

      return this.clone(stored);
    });
  }

  listAll() {
    return this.settings.map((s) => this.clone(s));
  }

  isNotificationEnabled(driverId: string): boolean {
    const settings = this.getSettings(driverId);
    return settings.notificationsEnabled !== false;
  }

  shouldDeliverNotification(
    driverId: string,
    channel?: string | null,
  ): boolean {
    if (!this.isNotificationEnabled(driverId)) {
      if (
        !channel ||
        channel === "driver_task" ||
        channel.startsWith("driver_")
      ) {
        return false;
      }
    }
    return true;
  }

  // --- Private helpers ---

  private extractDriverId(input: {
    recipientUserId?: string | null;
    channel?: string | null;
    title?: string | null;
    message?: string | null;
  }): string | null {
    if (input.recipientUserId && input.recipientUserId.trim()) {
      return input.recipientUserId.trim();
    }
    const text = `${input.title ?? ""} ${input.message ?? ""}`;
    const forDriverMatch = text.match(/(?:for\s+driver\s+)([\w-]+)/i);
    if (forDriverMatch && forDriverMatch[1]) {
      return forDriverMatch[1];
    }
    const driverDrvMatch = text.match(/(?:driver\s+)(drv-[\w-]+)/i);
    if (driverDrvMatch && driverDrvMatch[1]) {
      return driverDrvMatch[1];
    }
    const drvPatternMatch = text.match(/\b(drv-(?!20\d{2})[\w-]+)\b/i);
    if (drvPatternMatch && drvPatternMatch[1]) {
      return drvPatternMatch[1];
    }
    return null;
  }

  private attachNotificationInterception() {
    if (!this.auditNotificationService) return;
    const target = this.auditNotificationService as any;
    if (target.__driverSettingsFilterAttached) {
      return;
    }
    target.__driverSettingsFilterAttached = true;

    const originalRecordNotification = target.recordNotification.bind(
      this.auditNotificationService,
    );

    const sink: DriverTaskSink = this.auditNotificationService;
    sink.deliverDriverTaskNotice = (driverId, input) => {
      const deliver = (current: DriverSettings) => {
        if (current.notificationsEnabled !== false) {
          // Already checked the authoritative row. Do not filter it again
          // using the local snapshot from when this process started.
          originalRecordNotification(input);
        }
      };
      const current = this.readForDriver(driverId);
      if (current instanceof Promise) {
        return current.then(deliver, (error) => {
          // A failed preference read cannot undo a committed assignment or
          // statement. Report the error and do not use a stale opt-in.
          this.repository?.reportPersistenceFailure(
            error,
            "driver task notice",
          );
        });
      }
      deliver(current);
    };

    target.recordNotification = (input: any) => {
      const driverId = this.extractDriverId(input);
      if (
        driverId &&
        (!input.channel ||
          input.channel === "driver_task" ||
          input.channel.startsWith("driver_"))
      ) {
        if (!this.shouldDeliverNotification(driverId, input.channel)) {
          return {
            ...input,
            recipientUserId: input.recipientUserId ?? driverId,
            notificationId: `notif-suppressed-${randomUUID()}`,
            createdAt: new Date().toISOString(),
            readAt: null,
            status: "unread",
          };
        }
      }
      return originalRecordNotification(input);
    };
  }

  private clone(settings: DriverSettings): DriverSettings {
    return {
      ...settings,
      autoAcceptAllowed: { owned: this.ownedAutoAcceptAllowed() },
      ...(settings.autoAcceptByPlatform && {
        autoAcceptByPlatform: {
          owned: settings.autoAcceptByPlatform.owned === true,
        },
      }),
      preferredAreas: Array.isArray(settings.preferredAreas)
        ? [...settings.preferredAreas]
        : [],
    };
  }

  private enqueueSettingsWrite<T>(
    driverId: string,
    write: () => Promise<T>,
  ): Promise<T> {
    const previous = this.settingsWrites.get(driverId);
    if (!this.repository?.isEnabled() && !previous) {
      return write();
    }
    const result = previous ? previous.then(write) : write();
    const settled = result.then(
      () => {},
      () => {},
    );
    this.settingsWrites.set(driverId, settled);
    void settled.then(() => {
      if (this.settingsWrites.get(driverId) === settled) {
        this.settingsWrites.delete(driverId);
      }
    });
    return result;
  }

  private async persist(
    settings: DriverSettings,
    command: UpdateDriverSettingsCommand,
  ) {
    if (!this.repository?.isEnabled()) return;
    try {
      return await this.repository.upsert(settings, command);
    } catch (error: unknown) {
      this.repository.reportPersistenceFailure(error, "update_settings");
      throw error;
    }
  }

  private recordAudit(
    input: Omit<AuditLogRecord, "auditId" | "createdAt" | "requestId">,
    requestId?: string,
  ) {
    const log = { ...input };
    if (requestId) (log as any).requestId = requestId;
    this.auditNotificationService.recordAuditLog(log);
  }
}
