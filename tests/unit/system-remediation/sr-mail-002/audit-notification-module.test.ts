import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runInThisContext } from "node:vm";

import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAuditNotificationDeliveryService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.module";
import { NotificationDeliveryService } from "../../../../apps/api/src/modules/notification-delivery/notification-delivery.service";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const apiRequire = createRequire(resolve(repoRoot, "apps/api/package.json"));
apiRequire("reflect-metadata");
const { NestFactory } = apiRequire("@nestjs/core");

const strictCache = new Map<string, { exports: unknown }>();

// Strict-mode transpilation matching apps/api/tsconfig.json so nullable constructor
// types (e.g. NotificationDeliveryService | null) emit Object instead of masking
// missing @Inject tokens the way non-strict loaders can.
function loadStrictProduction<T>(relative: string): T {
  const file = resolve(repoRoot, relative);
  const cached = strictCache.get(file);
  if (cached) return cached.exports as T;
  const sourceRequire = createRequire(file);
  const module = { exports: {} as unknown };
  strictCache.set(file, module);
  const output = ts.transpileModule(readFileSync(file, "utf8"), {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
      esModuleInterop: true,
      strict: true,
      exactOptionalPropertyTypes: true,
      noUncheckedIndexedAccess: true,
    },
  });
  const requireSource = (id: string): unknown => {
    if (id === "@drts/contracts") {
      return loadStrictProduction("packages/contracts/src/index.ts");
    }
    if (id === "@drts/control-plane-auth") {
      return loadStrictProduction("packages/control-plane-auth/src/index.ts");
    }
    if (id.startsWith(".")) {
      const base = resolve(dirname(file), id);
      for (const candidate of [base, `${base}.ts`, resolve(base, "index.ts")]) {
        if (candidate.endsWith(".ts") && existsSync(candidate)) {
          return loadStrictProduction(candidate);
        }
      }
    }
    return sourceRequire(id);
  };
  const evaluate = runInThisContext(
    `(function(require,module,exports,__filename,__dirname){${output.outputText}\n})`,
    { filename: file },
  ) as (
    require: (id: string) => unknown,
    module: { exports: unknown },
    exports: unknown,
    filename: string,
    dirname: string,
  ) => void;
  evaluate(requireSource, module, module.exports, file, dirname(file));
  return module.exports as T;
}

const ISOLATED_ENV_KEYS = [
  "NOTIFICATION_OUTBOX_DIRECTORY",
  "NOTIFICATION_OUTBOX_TYPE",
  "DATABASE_URL",
  "MAILPIT_SMTP_PORT",
  "REMOTE_SMTP_HOST",
  "REMOTE_SMTP_PORT",
  "REMOTE_SMTP_USERNAME",
  "REMOTE_SMTP_PASSWORD",
  "REMOTE_SMTP_FROM_EMAIL",
  "REMOTE_SMTP_RECIPIENT_ALLOWLIST",
  "NOTIFICATION_FROM_EMAIL",
] as const;

describe("SR-MAIL-002 AuditNotificationModule delivery-service wiring", () => {
  const savedEnv = new Map<string, string | undefined>();
  let directory: string;

  beforeEach(async () => {
    savedEnv.clear();
    for (const key of ISOLATED_ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
    }
    delete process.env.NOTIFICATION_OUTBOX_TYPE;
    delete process.env.DATABASE_URL;
    delete process.env.REMOTE_SMTP_HOST;
    delete process.env.REMOTE_SMTP_PORT;
    delete process.env.REMOTE_SMTP_USERNAME;
    delete process.env.REMOTE_SMTP_PASSWORD;
    delete process.env.REMOTE_SMTP_FROM_EMAIL;
    delete process.env.REMOTE_SMTP_RECIPIENT_ALLOWLIST;
    delete process.env.NOTIFICATION_FROM_EMAIL;
    directory = await mkdtemp(join(tmpdir(), "sr-mail-002-module-outbox-"));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
    for (const key of ISOLATED_ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("degrades to a disabled delivery service (no bootstrap crash) when the outbox directory is not configured", () => {
    delete process.env.NOTIFICATION_OUTBOX_DIRECTORY;

    expect(createAuditNotificationDeliveryService()).toBeNull();
  });

  it("wires a real durable NotificationDeliveryService once the outbox directory is configured", () => {
    process.env.NOTIFICATION_OUTBOX_DIRECTORY = directory;
    delete process.env.MAILPIT_SMTP_PORT;

    const service = createAuditNotificationDeliveryService();

    expect(service).toBeInstanceOf(NotificationDeliveryService);
    // No MAILPIT_SMTP_PORT configured: the transport stays unavailable rather
    // than silently defaulting to a guessed provider.
    expect(service!.availability()).toBe("unavailable");
  });

  it("attaches the SMTP transport when MAILPIT_SMTP_PORT is also configured", () => {
    process.env.NOTIFICATION_OUTBOX_DIRECTORY = directory;
    process.env.MAILPIT_SMTP_PORT = "1025";

    const service = createAuditNotificationDeliveryService();

    expect(service!.availability()).toBe("available");
  });

  it("wires AuditNotificationService -> AuditNotificationEmailAdapter -> NotificationDeliveryService in a strict-compiled NestJS container", async () => {
    process.env.NOTIFICATION_OUTBOX_DIRECTORY = directory;
    delete process.env.MAILPIT_SMTP_PORT;

    const { AuditNotificationModule } = loadStrictProduction<{
      AuditNotificationModule: new () => unknown;
    }>("apps/api/src/modules/audit-notification/audit-notification.module.ts");
    const { AuditNotificationService } = loadStrictProduction<{
      AuditNotificationService: new (...args: never[]) => {
        dispatchApprovalNotification: (
          input: Record<string, unknown>,
        ) => Promise<{
          deduplicated: boolean;
          deliveredToUserIds: string[];
          skippedUserIds: string[];
        }>;
        listEmailDeliveries: () => Array<{
          deliveryId: string;
          templateKey: string;
          status: string;
          errorCode: string | null;
        }>;
      };
    }>("apps/api/src/modules/audit-notification/audit-notification.service.ts");
    const { AuditNotificationEmailAdapter } = loadStrictProduction<{
      AuditNotificationEmailAdapter: new (...args: never[]) => unknown;
    }>(
      "apps/api/src/modules/audit-notification/audit-notification.email-adapter.ts",
    );
    const { AuditLogRepository } = loadStrictProduction<{
      AuditLogRepository: new (...args: never[]) => unknown;
    }>("apps/api/src/modules/audit-notification/audit-log.repository.ts");
    const { NotificationDeliveryService: StrictNotificationDeliveryService } =
      loadStrictProduction<{
        NotificationDeliveryService: new (...args: never[]) => {
          enqueue: (input: Record<string, unknown>) => Promise<unknown>;
          get: (tenantId: string, deliveryId: string) => Promise<unknown>;
        };
      }>(
        "apps/api/src/modules/notification-delivery/notification-delivery.service.ts",
      );

    expect(
      Reflect.getMetadata("design:paramtypes", AuditNotificationService),
    ).toEqual([AuditLogRepository, AuditNotificationEmailAdapter]);
    const selfParams: Array<{ index: number; param: unknown }> =
      Reflect.getMetadata("self:paramtypes", AuditNotificationEmailAdapter) ||
      [];
    expect(
      selfParams.some(
        (p) => p.index === 0 && p.param === StrictNotificationDeliveryService,
      ),
    ).toBe(true);

    const appCtx = await NestFactory.createApplicationContext(
      AuditNotificationModule,
      { logger: false },
    );
    try {
      const service = appCtx.get(AuditNotificationService);
      const adapter = appCtx.get(AuditNotificationEmailAdapter);
      const deliveryService = appCtx.get(StrictNotificationDeliveryService);

      expect(deliveryService).toBeInstanceOf(StrictNotificationDeliveryService);
      expect(
        (service as unknown as { auditNotificationEmailAdapter: unknown })
          .auditNotificationEmailAdapter,
      ).toBe(adapter);
      expect(
        (adapter as unknown as { deliveryService: unknown }).deliveryService,
      ).toBe(deliveryService);

      const enqueueSpy = vi.spyOn(deliveryService, "enqueue");
      const tenantId = "tenant-strict-di-001";
      const requiredTemplates = [
        "new_request",
        "approaching_timeout",
        "approved",
        "rejected",
      ] as const;

      for (const templateKey of requiredTemplates) {
        await service.dispatchApprovalNotification({
          templateKey,
          tenantId,
          approvalRequestId: `approval-strict-${templateKey}`,
          bookingId: "BK-STRICT-001",
          orderId: "ORD-STRICT-001",
          timeoutAt: "2026-12-25T00:00:00.000Z",
          recipients: [
            {
              userId: "user-approver-strict-001",
              email: "approver@controlled-receiver.test",
              displayName: "Strict Approver",
              approvalNotificationOptOut: false,
            },
          ],
        });
      }

      expect(enqueueSpy).toHaveBeenCalledTimes(4);
      const deliveries = service.listEmailDeliveries();
      expect(deliveries).toHaveLength(4);
      for (const delivery of deliveries) {
        expect(delivery.status).not.toBe("unavailable");
        expect(delivery.errorCode).not.toBe("notification_outbox_unavailable");
        const stored = await deliveryService.get(tenantId, delivery.deliveryId);
        expect(stored).not.toBeNull();
      }

      const duplicate = await service.dispatchApprovalNotification({
        templateKey: "new_request",
        tenantId,
        approvalRequestId: "approval-strict-new_request",
        bookingId: "BK-STRICT-001",
        orderId: "ORD-STRICT-001",
        timeoutAt: "2026-12-25T00:00:00.000Z",
        recipients: [
          {
            userId: "user-approver-strict-001",
            email: "approver@controlled-receiver.test",
            displayName: "Strict Approver",
            approvalNotificationOptOut: false,
          },
        ],
      });
      expect(duplicate.deduplicated).toBe(true);
      expect(enqueueSpy).toHaveBeenCalledTimes(4);
    } finally {
      await appCtx.close();
    }
  }, 60_000);

  it("boots strict-compiled AuditNotificationModule cleanly and reports unavailable when outbox directory is unset", async () => {
    delete process.env.NOTIFICATION_OUTBOX_DIRECTORY;
    delete process.env.MAILPIT_SMTP_PORT;

    const { AuditNotificationModule } = loadStrictProduction<{
      AuditNotificationModule: new () => unknown;
    }>("apps/api/src/modules/audit-notification/audit-notification.module.ts");
    const { AuditNotificationService } = loadStrictProduction<{
      AuditNotificationService: new (...args: never[]) => {
        dispatchApprovalNotification: (
          input: Record<string, unknown>,
        ) => Promise<unknown>;
        listEmailDeliveries: () => Array<{
          status: string;
          errorCode: string | null;
        }>;
      };
    }>("apps/api/src/modules/audit-notification/audit-notification.service.ts");
    const { AuditNotificationEmailAdapter } = loadStrictProduction<{
      AuditNotificationEmailAdapter: new (...args: never[]) => unknown;
    }>(
      "apps/api/src/modules/audit-notification/audit-notification.email-adapter.ts",
    );
    const { NotificationDeliveryService: StrictNotificationDeliveryService } =
      loadStrictProduction<{
        NotificationDeliveryService: new (...args: never[]) => unknown;
      }>(
        "apps/api/src/modules/notification-delivery/notification-delivery.service.ts",
      );

    const appCtx = await NestFactory.createApplicationContext(
      AuditNotificationModule,
      { logger: false },
    );
    try {
      expect(appCtx.get(StrictNotificationDeliveryService)).toBeNull();
      const adapter = appCtx.get(AuditNotificationEmailAdapter);
      expect(
        (adapter as unknown as { deliveryService: unknown }).deliveryService,
      ).toBeNull();

      const service = appCtx.get(AuditNotificationService);
      await service.dispatchApprovalNotification({
        templateKey: "new_request",
        tenantId: "tenant-unconfigured-001",
        approvalRequestId: "approval-unconfigured-001",
        bookingId: "BK-UNCONFIG-001",
        orderId: "ORD-UNCONFIG-001",
        timeoutAt: "2026-12-25T00:00:00.000Z",
        recipients: [
          {
            userId: "user-approver-unconfig-001",
            email: "approver@controlled-receiver.test",
            displayName: "Unconfigured Approver",
            approvalNotificationOptOut: false,
          },
        ],
      });

      expect(service.listEmailDeliveries()[0]).toMatchObject({
        status: "unavailable",
        errorCode: "notification_outbox_unavailable",
      });
    } finally {
      await appCtx.close();
    }
  });
});
