import { PassengerPushDevicesService } from "../../../apps/api/src/modules/passenger-push-devices/passenger-push-devices.service";
import { PassengerPushDevicesRepository } from "../../../apps/api/src/modules/passenger-push-devices/passenger-push-devices.repository";
import { execFile } from "node:child_process";
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomUUID,
} from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import type { PoolClient } from "pg";
import type {
  DriverTaskRecord,
  PassengerDispatchDisclosureSnapshot,
  PassengerRideAccessToken,
} from "@drts/contracts";
import { DatabaseService } from "../../../apps/api/src/common/db/database.service";
import { PassengerJwtService } from "../../../apps/api/src/common/auth/passenger-jwt.service";
import type { RequestIdentity } from "../../../apps/api/src/common/auth/auth.types";
import { PassengerAccountRepository } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.repository";
import { PassengerAccountService } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.service";
import { PaymentMethodRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.repository";
import { PaymentMethodService } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.service";
import { PaymentChargeRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-charge.repository";
import { PaymentChargeService } from "../../../apps/api/src/modules/passenger-app/payment/payment-charge.service";
import { PaymentRefundRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.repository";
import { PaymentRefundService } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.service";
import { PaymentTokenCipher } from "../../../apps/api/src/modules/passenger-app/payment/payment-token-cipher";
import type { PaymentCapturePolicy } from "../../../apps/api/src/modules/passenger-app/payment/payment-capture.policy";
import type { PaymentRuntime } from "../../../apps/api/src/modules/passenger-app/payment/payment-runtime.config";
import type {
  BindResult,
  CaptureCommand,
  MoneyResult,
  PaymentProviderPort,
  RefundCommand,
} from "../../../apps/api/src/modules/passenger-app/payment/payment-provider.port";
import { MultiTaxiRepository } from "../../../apps/api/src/modules/multi-taxi/multi-taxi.repository";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import type { OwnedMobilityMultiTaxiTripCompletedEvent } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-events";
import { buildOrderFixture } from "../../../apps/api/tests/integration/voice-order-fixture";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { MultiTaxiService } from "../../../apps/api/src/modules/multi-taxi/multi-taxi.service";
import { PassengerBookingRepository } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.repository";
import { PassengerBookingService } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.service";
import { PassengerFareRepository } from "../../../apps/api/src/modules/passenger-app/fare/passenger-fare.repository";
import { ComplaintRepository } from "../../../apps/api/src/modules/complaint/complaint.repository";
import { ComplaintService } from "../../../apps/api/src/modules/complaint/complaint.service";
import { PassengerComplaintService } from "../../../apps/api/src/modules/passenger-app/complaint/passenger-complaint.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CertificateSupportRepository } from "../../../apps/api/src/modules/certificate-support/certificate-support.repository";
import { CertificateSupportService } from "../../../apps/api/src/modules/certificate-support/certificate-support.service";
import { PassengerFareService } from "../../../apps/api/src/modules/passenger-app/fare/passenger-fare.service";
import { ServiceAreaRepository } from "../../../apps/api/src/modules/service-area/service-area.repository";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { PassengerOtpRepository } from "../../../apps/api/src/modules/passenger-app/otp/passenger-otp.repository";
import { PassengerOtpService } from "../../../apps/api/src/modules/passenger-app/otp/passenger-otp.service";
import { PassengerOAuthTransactionRepository } from "../../../apps/api/src/modules/passenger-app/oauth/oauth-transaction.repository";
import { PassengerOAuthService } from "../../../apps/api/src/modules/passenger-app/oauth/passenger-oauth.service";
import { FacebookDataDeletionService } from "../../../apps/api/src/modules/passenger-app/oauth/facebook-data-deletion.service";
import type { NotificationDeliveryService } from "../../../apps/api/src/modules/notification-delivery/notification-delivery.service";
import type { OAuthStartResponse } from "@drts/contracts";
import {
  GOOGLE_OIDC_ENDPOINTS,
  LINE_OIDC_ENDPOINTS,
} from "../../../apps/api/src/modules/auth/oidc-id-token-verifier";
import { FACEBOOK_GRAPH_ORIGIN } from "../../../apps/api/src/modules/passenger-app/oauth/facebook-oauth";
import { w7PostgresTarget } from "../../integration/voice-customer-service/w7-local-postgres";

type ViLike = (typeof import("vitest"))["vi"];
const fallbackVi = {
  fn: <T extends (...args: any[]) => any>(impl?: T) => {
    const calls: Parameters<T>[] = [];
    let currentImpl: T | undefined = impl;
    const queue: Array<(...args: Parameters<T>) => ReturnType<T>> = [];
    const fn = ((...args: Parameters<T>) => {
      calls.push(args);
      const next = queue.shift();
      if (next) return next(...args);
      return currentImpl ? currentImpl(...args) : undefined;
    }) as any;
    fn.mock = { calls };
    fn.mockImplementation = (next: T) => {
      currentImpl = next;
      return fn;
    };
    fn.mockImplementationOnce = (next: T) => {
      queue.push(next);
      return fn;
    };
    fn.mockResolvedValue = (value: Awaited<ReturnType<T>>) => {
      currentImpl = (async () => value) as unknown as T;
      return fn;
    };
    fn.mockResolvedValueOnce = (value: Awaited<ReturnType<T>>) => {
      queue.push((async () => value) as unknown as T);
      return fn;
    };
    fn.mockRejectedValueOnce = (reason: unknown) => {
      queue.push((async () => {
        throw reason;
      }) as unknown as T);
      return fn;
    };
    return fn as ReturnType<ViLike["fn"]>;
  },
  stubEnv: (name: string, value: string) => {
    process.env[name] = value;
  },
  stubGlobal: (name: string, value: unknown) => {
    Reflect.set(globalThis, name, value);
  },
} as unknown as ViLike;
const vi: ViLike =
  (Reflect.get(globalThis, "vi") as ViLike | undefined) ?? fallbackVi;

const require = createRequire(
  path.resolve(process.cwd(), "apps/api/package.json"),
);
require("reflect-metadata");
const { Pool } = require("pg") as typeof import("pg");
const jwt = require("jsonwebtoken") as typeof import("jsonwebtoken");
const nativeFetch = globalThis.fetch;
// Default payment DB/HTTP callers remain hosted-only, even with a W7 opt-in.
export const hostedPaymentEnabled = process.env.GITHUB_ACTIONS === "true";
const databaseUrl =
  process.env.PASSENGER_APP_TEST_DATABASE_URL || process.env.DATABASE_URL;
function resolveDatabaseUrl(): string | undefined {
  return (
    process.env.PASSENGER_APP_TEST_DATABASE_URL ||
    process.env.DATABASE_URL ||
    databaseUrl
  );
}
const runFile = promisify(execFile);

/** Public fixture keys, used only by guarded tests; never deployment config. */
export function accountSigningFixture() {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv(
    "JWT_KEY_RING_JSON",
    JSON.stringify([
      {
        kid: "qa-account-fixture",
        status: "active",
        algorithm: "HS256",
        publicKey: "public-synthetic-account-fixture-never-for-deployment",
        privateKey: "public-synthetic-account-fixture-never-for-deployment",
      },
    ]),
  );
  vi.stubEnv("JWT_RETIRED_KIDS", "");
}

/** Observe real PG errors without changing rows, SQL, parameters or rejection.
 * Production deliberately sanitizes persistence errors; code/position/hash
 * identify an SQL defect without logging a token, credential or raw message. */
export class DiagnosedDatabaseService extends DatabaseService {
  // Case-local observation after the actual native query, on its leased client.
  // Used to hold an existing acquired row lock; never substitutes SQL/results.
  leaseObserver?: (sql: string, client: PoolClient) => Promise<void>;
  probe:
    | {
        begin: () => Promise<void>;
        sessions: Set<number>;
        statements: {
          pid: number;
          verb: string;
          sqlSha256: string;
          lockKeyHash?: string;
        }[];
        proveContention: boolean;
        firstLock?: {
          key: string;
          holder: number;
          waiter?: number;
          acquired: Promise<void>;
          signalAcquired: () => void;
          entered: Promise<void>;
          signal: () => void;
        };
        contention: { key: string; holder: number; waiter: number }[];
        mutations: { pid: number; sqlSha256: string }[];
      }
    | undefined;
  override async connect(): Promise<PoolClient> {
    const client = await super.connect();
    {
      // Instrument only the leased production executor. Pool.query uses the
      // callback overload on returned clients; preserve that API and restore
      // the exact native method before releasing this lease back to the pool.
      const nativeQuery = client.query;
      const query = client.query.bind(client);
      const release = client.release.bind(client);
      let backendPid: number | undefined;
      const observe = async (sql: string, values?: unknown[]) => {
        const probe = this.probe;
        if (probe && backendPid === undefined)
          backendPid = (await query("SELECT pg_backend_pid() AS pid")).rows[0]
            .pid as number;
        const pid = backendPid;
        const lockKeyHash =
          probe && sql.includes("pg_advisory_xact_lock")
            ? createHash("sha256").update(String(values?.[0])).digest("hex")
            : undefined;
        if (probe?.proveContention && lockKeyHash && pid !== undefined) {
          if (!probe.firstLock) {
            let signal!: () => void;
            let signalAcquired!: () => void;
            const entered = new Promise<void>((resolve) => {
              signal = resolve;
            });
            const acquired = new Promise<void>((resolve) => {
              signalAcquired = resolve;
            });
            probe.firstLock = {
              key: lockKeyHash,
              holder: pid,
              acquired,
              signalAcquired,
              entered,
              signal,
            };
          } else if (
            probe.firstLock.key === lockKeyHash &&
            probe.firstLock.holder !== pid
          ) {
            // Independent pools can deliver packets in a different order
            // from JS dispatch. Send the second unchanged native lock query
            // only after the first client actually acquired its lock.
            await probe.firstLock.acquired;
          }
        }
        const execution = query(sql, values);
        if (
          probe?.proveContention &&
          probe.firstLock &&
          probe.firstLock.key === lockKeyHash &&
          probe.firstLock.holder !== pid
        ) {
          probe.firstLock.waiter = pid!;
          probe.firstLock.signal();
        }
        const releaseAcquisition = () => {
          const lock = probe?.firstLock;
          if (lock && lock.key === lockKeyHash && lock.holder === pid)
            lock.signalAcquired();
        };
        const result = await execution.catch((error: unknown) => {
          // Release the dispatch latch on native failure too; retain the
          // original rejection and avoid leaving the second executor hung.
          releaseAcquisition();
          const fields =
            error && typeof error === "object"
              ? (error as Record<string, unknown>)
              : {};
          const metadata: Record<string, string> = {
            sqlSha256: createHash("sha256").update(sql).digest("hex"),
          };
          for (const key of [
            "code",
            "position",
            "schema",
            "table",
            "column",
            "constraint",
          ]) {
            if (typeof fields[key] === "string") metadata[key] = fields[key];
          }
          process.stderr.write(
            `Payment QA SQL failure ${JSON.stringify(metadata)}\n`,
          );
          throw error;
        });
        releaseAcquisition();
        await this.leaseObserver?.(sql, client);
        if (probe && pid !== undefined) {
          probe.statements.push({
            pid,
            verb: sql.trim().split(/\s+/)[0]!,
            sqlSha256: createHash("sha256").update(sql).digest("hex"),
            ...(lockKeyHash ? { lockKeyHash } : {}),
          });
          const lock = probe.firstLock;
          if (
            probe.proveContention &&
            lock &&
            lock.key === lockKeyHash &&
            lock.holder === pid &&
            !probe.contention.length
          ) {
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                lock.entered,
                new Promise<never>((_, reject) => {
                  timeout = setTimeout(
                    () =>
                      reject(
                        new Error(
                          "Second production lock attempt was not issued.",
                        ),
                      ),
                    2000,
                  );
                }),
              ]);
              const deadline = performance.now() + 1000;
              let blocked = false;
              do {
                // Observe on the real holder client; no third connection,
                // fabricated result or business SQL changes.
                const observation = await query(
                  "SELECT pg_blocking_pids($1::integer) AS blockers",
                  [lock.waiter!],
                );
                blocked = (observation.rows[0].blockers as number[]).includes(
                  pid,
                );
                if (!blocked)
                  await new Promise((resolve) => setTimeout(resolve, 10));
              } while (!blocked && performance.now() < deadline);
              if (!blocked)
                throw new Error(
                  "Actual production clients did not contend on the same advisory key.",
                );
              probe.contention.push({
                key: lock.key,
                holder: pid,
                waiter: lock.waiter!,
              });
            } finally {
              if (timeout) clearTimeout(timeout);
            }
          }
        }
        if (probe && sql.trim() === "BEGIN") {
          probe.sessions.add(pid!);
          await probe.begin();
        }
        if (probe && pid !== undefined && /^\s*(INSERT|UPDATE)/i.test(sql)) {
          probe.mutations.push({
            pid,
            sqlSha256: createHash("sha256").update(sql).digest("hex"),
          });
        }
        return result;
      };
      client.query = ((...args: unknown[]) => {
        if (typeof args[0] !== "string" || typeof args.at(-1) === "function") {
          return Reflect.apply(nativeQuery, client, args);
        }
        return observe(args[0], args[1] as unknown[] | undefined);
      }) as typeof client.query;
      client.release = (...args) => {
        client.query = nativeQuery;
        return release(...args);
      };
    }
    return client;
  }
}
export const syntheticPolicy: PaymentCapturePolicy = {
  retryDelaysMs: [0],
  retryDefinitiveDeclines: false,
  unknownReadbackDelaysMs: [0, 0],
};

/** Explicitly simulated issuer/credential/payment facts, never legal E04 evidence. */
export const simulatedE04 = {
  fleetOperatorName: "QA simulated operator <escaped>",
  driverSurname: "歐陽",
  driverRegistrationMasked: "••••0042",
  fareBreakdown: {
    startMinor: 8501,
    distanceMinor: 1303,
    delayMinor: 0,
    nightMinor: 0,
  },
  paymentMethodDisplay: "QA simulated captured card ••••0042",
};

/** Harmless, scripted PSP boundary. No adapter, network, device or real policy. */
export class SyntheticPaymentProvider implements PaymentProviderPort {
  readonly name = "qa_synthetic_psp";
  readonly available = true;
  bind = vi.fn(
    async (credential: string, key: string): Promise<BindResult> => ({
      status: "completed",
      card: {
        token: `qa.stored.${credential}.${key}`,
        last4: "0042",
        cardType: "SYNTHETIC",
        expiryMonth: "12",
        expiryYear: "2099",
      },
    }),
  );
  capture = vi.fn(
    async (command: CaptureCommand): Promise<MoneyResult> => ({
      status: "completed",
      providerRef: `qa.capture.${command.idempotencyKey}`,
    }),
  );
  readCapture = vi.fn(
    async (key: string): Promise<MoneyResult> => ({
      status: "completed",
      providerRef: `qa.capture.${key}`,
    }),
  );
  refund = vi.fn(
    async (command: RefundCommand): Promise<MoneyResult> => ({
      status: "completed",
      providerRef: `qa.refund.${command.idempotencyKey}`,
    }),
  );
  readRefund = vi.fn(
    async (key: string): Promise<MoneyResult> => ({
      status: "completed",
      providerRef: `qa.refund.${key}`,
    }),
  );
}

export function platformIdentity(): RequestIdentity {
  return {
    authMode: "jwt_bearer",
    actorType: "platform_admin",
    actorId: "qa-ops",
    realm: "platform",
    tenantId: null,
    roleFamilies: ["platform"],
    roles: [],
    scopes: ["billing:write"],
    requestId: null,
  };
}

/** Production migration runner on an owned template; cloned cases preserve
 * immutable audit triggers. Cleanup drops only successfully created names. */
export class PaymentPostgresHarness {
  private readonly template = `pax_payment_tpl_${randomUUID().replaceAll("-", "")}`;
  private readonly created = new Set<string>();
  private admin?: InstanceType<typeof Pool>;
  private activeName: string | undefined;
  pool: InstanceType<typeof Pool> | undefined;
  database!: DatabaseService;
  methods!: PaymentMethodRepository;
  methodService!: PaymentMethodService;
  charges!: PaymentChargeRepository;
  chargeService!: PaymentChargeService;
  refunds!: PaymentRefundRepository;
  refundService!: PaymentRefundService;
  accounts!: PassengerAccountService;
  accountStore!: PassengerAccountRepository;
  provider!: SyntheticPaymentProvider;
  cipher!: PaymentTokenCipher;
  runtime!: PaymentRuntime;
  taxi!: MultiTaxiRepository;
  owned!: OwnedMobilityRepository;
  private peers: DiagnosedDatabaseService[] = [];

  private w7Target?: ReturnType<typeof w7PostgresTarget>;

  async openForW7(): Promise<void> {
    const target = w7PostgresTarget();
    if (!target) throw new Error("W7 requires an explicit PostgreSQL target.");
    this.w7Target = target;
    await this.openTemplate(target.url);
  }

  async open(): Promise<void> {
    if (!hostedPaymentEnabled)
      throw new Error("Payment DB/HTTP is GitHub-hosted only.");
    const activeDatabaseUrl = resolveDatabaseUrl();
    if (!activeDatabaseUrl)
      throw new Error(
        "Hosted Payment QA requires PASSENGER_APP_TEST_DATABASE_URL or DATABASE_URL; missing configuration is a failure.",
      );
    await this.openTemplate(activeDatabaseUrl);
  }

  private async openTemplate(activeDatabaseUrl: string): Promise<void> {
    this.admin = new Pool({
      connectionString: activeDatabaseUrl,
      connectionTimeoutMillis: 10000,
    });
    await this.admin.query(`CREATE DATABASE "${this.template}"`);
    this.created.add(this.template);
    // Require the native client: never take the runner's Docker fallback.
    const { stdout: psqlVersion } = await runFile("psql", ["--version"]);
    const { stdout: checkout } = await runFile("git", ["rev-parse", "HEAD"]);
    const { stdout } = await runFile(
      "bash",
      ["operations/database/db-apply.sh"],
      {
        env: { ...process.env, DATABASE_URL: this.url(this.template) },
        timeout: this.w7Target?.source === "local-postgres" ? 360_000 : 180_000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    process.stdout.write(
      `Payment QA migration execution ${JSON.stringify({
        argv: ["bash", "operations/database/db-apply.sh"],
        cwd: process.cwd(),
        utc: new Date().toISOString(),
        checkoutSha: checkout.trim(),
        node: process.version,
        psql: psqlVersion.trim(),
        ...(this.w7Target?.source === "local-postgres"
          ? { source: this.w7Target.source, runId: null }
          : { runId: process.env.GITHUB_RUN_ID }),
        ownedDatabase: this.template,
        exitCode: 0,
      })}\n${stdout}\n`,
    );
    const verifier = new Pool({ connectionString: this.url(this.template) });
    try {
      const files = (await readdir("infra/migrations"))
        .filter((name) => /^V[0-9A-Z]+__.+\.sql$/.test(name))
        .sort();
      const checksums = new Map<string, string>();
      for (const file of files) {
        checksums.set(
          file,
          createHash("sha256")
            .update(await readFile(`infra/migrations/${file}`))
            .digest("hex"),
        );
      }
      const applied = await verifier.query(
        "SELECT version,file_name,checksum FROM admin.schema_migrations ORDER BY version",
      );
      // db-apply intentionally canonicalizes identical signatures (V0036 and
      // V0047 are byte-identical). Include V0018A and require every distinct
      // checkout checksum, plus an actual source filename/version for each row.
      // Do not require a second ledger row for a runner-deduplicated file.
      const distinct = new Set(checksums.values());
      if (applied.rows.length !== distinct.size)
        throw new Error(
          "Production migration signature count differs from checkout.",
        );
      for (const row of applied.rows) {
        if (
          checksums.get(row.file_name) !== row.checksum ||
          row.version !== row.file_name.split("__")[0]
        ) {
          throw new Error(
            `Production migration provenance differs: ${row.file_name}`,
          );
        }
      }
      const recorded = new Set(applied.rows.map((row) => row.checksum));
      if (
        recorded.size !== distinct.size ||
        [...distinct].some((checksum) => !recorded.has(checksum))
      )
        throw new Error(
          "A production migration checksum is missing from the runner ledger.",
        );
      process.stdout.write(
        `Payment QA: full db-apply exit=0; ${files.length} source files / ${distinct.size} distinct migration checksums verified; runner stdout SHA256=${createHash("sha256").update(stdout).digest("hex")}\n`,
      );
    } finally {
      await verifier.end();
    }
  }

  private url(name: string): string {
    const url = new URL(this.w7Target?.url ?? resolveDatabaseUrl()!);
    url.pathname = `/${name}`;
    return url.toString();
  }

  private async closeCase(): Promise<void> {
    const database = this.database;
    const pool = this.pool;
    // Detach before awaiting cleanup so a timed-out hook cannot end the same
    // pool twice and obscure the original failure on subsequent cases.
    this.database = undefined as unknown as DatabaseService;
    this.pool = undefined;
    const peers = this.peers;
    this.peers = [];
    await Promise.all(peers.map((peer) => peer.onModuleDestroy()));
    await database?.onModuleDestroy();
    await pool?.end();
    if (this.activeName) {
      await this.admin!.query(`DROP DATABASE "${this.activeName}"`);
      this.created.delete(this.activeName);
      this.activeName = undefined;
    }
  }

  async reset(options?: {
    runtime?: PaymentRuntime;
    capturePolicy?: PaymentCapturePolicy | null;
  }): Promise<void> {
    if (this.w7Target?.source === "local-postgres" && options?.runtime)
      throw new Error("Local W7 requires the synthetic payment provider.");
    await this.closeCase();
    const name = `pax_payment_case_${randomUUID().replaceAll("-", "")}`;
    await this.admin!.query(
      `CREATE DATABASE "${name}" TEMPLATE "${this.template}"`,
    );
    this.created.add(name);
    this.activeName = name;
    this.pool = new Pool({
      connectionString: this.url(name),
      max: 12,
      connectionTimeoutMillis: 10000,
    });
    const previous = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = this.url(name);
      this.database = new DiagnosedDatabaseService();
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
    this.provider = new SyntheticPaymentProvider();
    this.cipher =
      options?.runtime?.cipher ??
      new PaymentTokenCipher(
        JSON.stringify({
          activeKeyId: "qa-only",
          keys: { "qa-only": Buffer.alloc(32, 42).toString("base64") },
        }),
      );
    const runtime: PaymentRuntime = options?.runtime ?? {
      provider: this.provider,
      cipher: this.cipher,
    };
    this.runtime = runtime;
    const policy =
      options?.capturePolicy !== undefined
        ? options.capturePolicy
        : syntheticPolicy;
    this.methods = new PaymentMethodRepository(this.database);
    this.methodService = new PaymentMethodService(this.methods, runtime);
    this.taxi = new MultiTaxiRepository(this.database);
    this.owned = new OwnedMobilityRepository(this.database, this.taxi);
    this.charges = new PaymentChargeRepository(this.database);
    this.chargeService = new PaymentChargeService(
      this.charges,
      runtime,
      policy,
    );
    this.refunds = new PaymentRefundRepository(this.database);
    this.refundService = new PaymentRefundService(this.refunds, runtime);
    this.accountStore = new PassengerAccountRepository(this.database);
    this.accounts = new PassengerAccountService(
      this.accountStore,
      new PassengerJwtService(),
    );
  }

  async close(): Promise<void> {
    try {
      await this.closeCase();
      for (const name of this.created) {
        await this.admin!.query(`DROP DATABASE "${name}"`);
        this.created.delete(name);
      }
    } finally {
      await this.admin?.end();
    }
  }

  /** UV-PBX-004-BOOKING-COMMAND-STOP: VoiceBookingCommandService.acceptNew
   * now reads the shared `voice.admissionStopped` flag inside its own
   * transaction before writing a new command. The full production migration
   * runner this harness applies (V0146) seeds it stopped by default, same as
   * every real product/cloud environment. A case that needs a voice command
   * to actually commit opts in explicitly, only against its own disposable
   * per-case database -- this never touches shared dev. */
  async allowVoiceCommandMutations(): Promise<void> {
    await this.pool!.query(
      "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped'",
    );
  }

  async account(): Promise<string> {
    const id = `drts_passenger_${randomUUID()}`;
    await this.accountStore.transaction((tx) =>
      tx.insertAccount({
        drtsPassengerId: id,
        displayName: "Synthetic QA",
        contactPhoneVerified: false,
        contactConsent: false,
        status: "active",
        createdAt: new Date().toISOString(),
      }),
    );
    return id;
  }

  async authenticatedAccount(
    provider: "email" | "google" | "line" = "email",
    subject = `qa-${randomUUID()}@example.invalid`,
  ) {
    const account = await this.accounts.findOrCreateByIdentity(
      provider,
      subject,
    );
    const session = await this.accounts.issueSession(
      account.drtsPassengerId,
      "QA synthetic UA",
      { provider, subject },
    );
    const identity = await this.accounts.authenticateAccessToken(
      session.accessToken,
    );
    if (!identity)
      throw new Error(
        "Fixture session did not authenticate through production storage.",
      );
    return {
      owner: account.drtsPassengerId,
      account,
      session,
      identity,
      provider,
      subject,
    };
  }

  peerDatabase(): DatabaseService {
    if (!hostedPaymentEnabled || !this.activeName)
      throw new Error("Peer DB requires an opened hosted-owned case.");
    const previous = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = this.url(this.activeName);
      const peer = new DiagnosedDatabaseService();
      this.peers.push(peer);
      return peer;
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  }

  /** Pool acquire hook observes the exact clients that execute native Pool.query
   * (OAuth CAS uses that API). Diagnostic PID reads use those same clients. */
  async nativeQuerySessions<T>(
    databases: DatabaseService[],
    work: () => Promise<T>,
  ) {
    const pending: Promise<number>[] = [];
    const listeners = databases.map((database) => {
      const pool = Reflect.get(database, "pool") as InstanceType<typeof Pool>;
      const handler = (client: PoolClient) => {
        pending.push(
          client
            .query("SELECT pg_backend_pid() AS pid")
            .then((result) => result.rows[0].pid as number),
        );
      };
      pool.on("acquire", handler);
      return { pool, handler };
    });
    try {
      const result = await work();
      const sessions = await Promise.all(pending);
      process.stdout.write(
        `PAX QA native Pool.query executor PIDs ${JSON.stringify({ sessions })}\n`,
      );
      return { result, sessions };
    } finally {
      for (const { pool, handler } of listeners) pool.off("acquire", handler);
    }
  }

  async method(owner: string, credential = `qa.credential.${randomUUID()}`) {
    const result = await this.methodService.bind(owner, {
      provider_token: credential,
    });
    if (result.status !== "completed" || !result.method)
      throw new Error("Synthetic binding did not complete.");
    return result.method;
  }

  async ride(
    owner: string,
    methodId: string,
  ): Promise<OwnedMobilityMultiTaxiTripCompletedEvent> {
    const orderId = randomUUID();
    const tripId = randomUUID();
    const quoteId = randomUUID();
    const now = new Date().toISOString();
    // Dependency fixture only: formal V0112 snapshot, no replacement DDL or payment SQL.
    await this.pool!.query(
      `INSERT INTO passenger.fare_quote_snapshots
      (fare_snapshot_id,drts_passenger_id,fare_version,origin_lat,origin_lng,destination_lat,destination_lng,
       scheduled_at,route,tariff_snapshot,breakdown,service_area_evaluation,estimated_min,estimated_max,created_at,expires_at)
      VALUES ($1,$2,'taipei-20230401',25,121,25.1,121.1,now()+interval '1 hour','{}','{}','{}','{}',85,500,$3,$3::timestamptz+interval '15 minutes')`,
      [quoteId, owner, now],
    );
    await this.pool!.query(
      `INSERT INTO passenger.booking_histories
      (drts_passenger_id,order_id,fare_snapshot_id,passenger_confirmed_at) VALUES ($1,$2,$3,$4)`,
      [owner, orderId, quoteId, now],
    );
    const order = buildOrderFixture({
      orderId,
      status: "completed",
      runtimeProfileCode: "multi_taxi_direct",
      orderSource: "portal",
      serviceBucket: "standard_taxi",
      dispatchSemantics: "reservation",
      passenger: {
        passengerId: owner,
        name: "Synthetic QA",
        phone: "0900000000",
      },
      paymentMethodTokenRef: methodId,
    });
    const task: DriverTaskRecord = {
      taskId: tripId,
      orderId,
      dispatchJobId: randomUUID(),
      assignmentId: randomUUID(),
      driverId: "qa-driver",
      vehicleId: "qa-vehicle",
      sourcePlatform: null,
      routeProvided: false,
      waypoints: [],
      status: "completed",
      acceptedAt: now,
      departedAt: now,
      arrivedPickupAt: now,
      startedAt: now,
      completedAt: now,
      actualDistanceKm: 2,
      actualDurationSec: 600,
      fare: { amountMinor: 125, currency: "TWD" },
      proof: null,
    };
    await this.owned.persistChanges({ orders: [order], driverTasks: [task] });
    return {
      runtimeProfileCode: "multi_taxi_direct",
      orderId,
      tripId,
      plateNo: "QA-0000",
      pickupAt: now,
      dropoffAt: now,
      travelDurationSeconds: 600,
      routeSummary: "synthetic",
      distanceMeters: 2000,
      fareMinor: 125,
      tollMinor: 0,
      currency: "TWD",
      consumerServicePhone: "02-2944-0985",
      authorityComplaintPhone: "1999",
      completedAt: now,
    };
  }

  async obligation() {
    const owner = await this.account();
    const method = await this.method(owner);
    const event = await this.ride(owner, method.paymentMethodId);
    return { owner, method, event };
  }

  /** Relational dependency fixtures, never a claim of real PSP or legal E04 facts.
   * No Payment bind prerequisite is required for independent Receipt/CRM QA. */
  async receiptTrip(owner: string, paid = true) {
    const event = await this.ride(owner, randomUUID());
    event.pickupAt = new Date(
      Date.parse(event.completedAt) - 600000,
    ).toISOString();
    event.fareMinor = 19037;
    event.tollMinor = 271;
    event.driverSurname = "歐陽";
    event.driverSurnameSource = "driver_profile_declared";
    event.driverSurnameProfileUpdatedAt = event.completedAt;
    event.actualFareBreakdown = {
      startMinor: 8501,
      distanceMinor: 1303,
      delayMinor: 0,
      nightMinor: 0,
    };
    const state = await this.owned.loadState();
    const task = state.driverTasks.find((row) => row.taskId === event.tripId)!;
    task.startedAt = event.pickupAt;
    task.fare = { amountMinor: event.fareMinor, currency: event.currency };
    const snapshot: PassengerDispatchDisclosureSnapshot = {
      snapshotId: randomUUID(),
      runtimeProfileCode: "multi_taxi_direct",
      orderId: event.orderId,
      bookingId: null,
      dispatchJobId: task.dispatchJobId,
      assignmentId: task.assignmentId,
      assignmentVersion: 1,
      vehicle: {
        vehicleId: task.vehicleId,
        make: "QA",
        model: "synthetic",
        plateNo: event.plateNo,
        modelYear: 2099,
        doorCount: 4,
        color: null,
        profileVersion: 1,
      },
      driver: {
        driverId: task.driverId,
        displayName: "Synthetic driver",
        registrationMaskedDisplay: "••••0042",
        registrationStatus: "verified_active",
        registrationEffectiveUntil: "2099-01-01T00:00:00Z",
        credentialVersion: 1,
      },
      rating: {
        displayState: "new_driver",
        averageRating: null,
        ratingCount: 0,
        aggregateVersion: 1,
      },
      eta: { minutes: null, calculatedAt: null, locationFreshness: "missing" },
      routeFare: {
        routeSnapshotId: randomUUID(),
        quoteSnapshotId: randomUUID(),
        orderId: event.orderId,
        pickup: {
          address: "Synthetic origin",
          lat: 25,
          lng: 121,
          coordinateSource: "manual_pin",
          geocodeConfidence: "manual",
          resolvedAt: event.pickupAt,
        },
        dropoff: {
          address: "Synthetic destination",
          lat: 25.1,
          lng: 121.1,
          coordinateSource: "manual_pin",
          geocodeConfidence: "manual",
          resolvedAt: event.pickupAt,
        },
        estimatedDistanceMeters: 2000,
        estimatedDurationSeconds: 600,
        encodedPolyline: null,
        chargingMode: "meter_estimate",
        estimatedFareMinor: 125,
        payableFareMinor: null,
        currency: "TWD",
        farePolicyId: "qa-fixture",
        farePolicyVersion: "qa-fixture",
        fareChangeRuleId: "qa-fixture",
        fareChangeRuleVersion: "qa-fixture",
        fareChangeRuleDisplayText: "Synthetic dependency",
        passengerConfirmedAt: event.pickupAt,
        generatedAt: event.pickupAt,
      },
      createdAt: event.pickupAt,
      supersededAt: null,
    };
    await this.owned.persistChanges({
      driverTasks: [task],
      passengerDisclosureSnapshots: [snapshot],
    });
    if (paid)
      await this.pool!.query(
        `INSERT INTO billing.multi_taxi_passenger_payments
       (payment_id,order_id,provider_payment_ref,status,amount_minor,currency)
       VALUES ($1,$2,'qa-simulated-capture','captured',$3,$4)`,
        [randomUUID(), event.orderId, event.fareMinor, event.currency],
      );
    return event;
  }

  async receiptServices() {
    // Audit service uses its existing memory boundary; no email/provider delivery.
    const audit = new AuditNotificationService();
    const complaintRepository = new ComplaintRepository(this.database);
    const complaints = new ComplaintService(audit, complaintRepository);
    const certificates = new CertificateSupportService(
      new CertificateSupportRepository(this.database),
    );
    const owned = new OwnedMobilityService(
      {} as never,
      audit,
      {
        registerRecordingAttachmentListener() {},
        registerRecordingStateChangeListener() {},
      } as never,
      {} as never,
      undefined,
      this.owned,
    );
    // Only hydration; do not register this service for scheduler bootstrap.
    await owned.onModuleInit();
    const multi = new MultiTaxiService(
      owned,
      this.taxi,
      undefined,
      audit,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      certificates,
      complaints,
    );
    const booking = new PassengerBookingService(
      new PassengerBookingRepository(this.database),
      multi,
      new PassengerFareRepository(this.database),
      this.accountStore,
      complaints,
      new PassengerPushDevicesService(
        new PassengerPushDevicesRepository(this.database),
      ),
    );
    return {
      audit,
      owned,
      multi,
      booking,
      complaints,
      complaintRepository,
      certificates,
      passengerComplaints: new PassengerComplaintService(booking, complaints),
    };
  }

  /** Separate native booking factory: no changes to historical receipt fixtures.
   * Approved authority is synthetic configuration persisted/hydrated by the real
   * repository. Audit/events are harmless sinks, not live provider delivery. */
  async bookingServices(database: DatabaseService = this.database) {
    const taxi = new MultiTaxiRepository(database);
    if (!(await taxi.loadState()).authorizations.length) {
      const now = new Date().toISOString();
      await taxi.persistAuthorization({
        authorizationId: randomUUID(),
        operatorId: "qa-synthetic-operator",
        authorityCode: "QA-SYNTHETIC",
        businessPlanVersion: "qa-native-booking",
        status: "approved",
        serviceAreaCodes: ["TPE"],
        activeFareVersionId: "taipei-20230401",
        effectiveFrom: "2023-04-01T00:00:00.000Z",
        effectiveUntil: null,
        createdAt: now,
        updatedAt: now,
      });
    }
    const audit = new AuditNotificationService();
    const published = vi.fn();
    const owned = new OwnedMobilityService(
      {} as never,
      audit,
      {
        registerRecordingAttachmentListener() {},
        registerRecordingStateChangeListener() {},
      } as never,
      {} as never,
      { publishOrderCreated: published, publishOrderUpdated() {} } as never,
      new OwnedMobilityRepository(database, taxi),
    );
    await owned.onModuleInit();
    const multi = new MultiTaxiService(owned, taxi, undefined, audit);
    await multi.onModuleInit();
    const repository = new PassengerBookingRepository(database);
    const booking = new PassengerBookingService(
      repository,
      multi,
      new PassengerFareRepository(database),
      new PassengerAccountRepository(database),
      undefined,
      new PassengerPushDevicesService(
        new PassengerPushDevicesRepository(database),
      ),
    );
    return { booking, repository, multi, owned, taxi, published };
  }

  /** Harmless grant fixture persisted by the actual token repository. Its
   * digest, scope, expiry, subject and transaction checks remain production. */
  async receiptToken(orderId: string, legacySubject?: string) {
    const order = (await this.owned.loadState()).orders.find(
      (row) => row.orderId === orderId,
    );
    if (!order) throw new Error("Token fixture requires an owned order.");
    if (legacySubject) {
      order.passenger.passengerId = legacySubject;
      await this.owned.persistChanges({ orders: [order] });
    }
    const subject = order.passenger.passengerId;
    if (!subject)
      throw new Error("Token fixture requires a passenger subject.");
    const raw = `qa-ride-token-${randomUUID()}`;
    const record: PassengerRideAccessToken = {
      tokenId: randomUUID(),
      orderId,
      passengerSubjectRef: subject,
      scopes: ["ride:read", "ride:rate", "receipt:read"],
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      revokedAt: null,
    };
    await this.taxi.persistRideAccessToken(
      record,
      createHash("sha256")
        .update(
          `${process.env.PASSENGER_RIDE_TOKEN_PEPPER?.trim() ?? ""}\0${raw}`,
        )
        .digest("hex"),
    );
    return { raw, record };
  }

  async fareServices() {
    const areaRepository = new ServiceAreaRepository(this.database);
    const seedView = new ServiceAreaService(areaRepository);
    await seedView.onModuleInit();
    // Persist the actual existing catalog/policies, then rehydrate via the
    // production repository. Empty storage alone does not remove defaults.
    for (const area of seedView.listServiceAreas())
      await areaRepository.persistServiceArea(area);
    for (const policy of seedView.listStopPolicies())
      await areaRepository.persistStopPolicy(policy);
    const areas = new ServiceAreaService(areaRepository);
    await areas.onModuleInit();
    const geo = {
      route: vi.fn(async () => ({
        provider: "qa-captured-geo",
        distanceMeters: 1251,
        durationSeconds: 60,
        encodedPolyline: "qa-captured-polyline",
        generatedAt: new Date().toISOString(),
      })),
    };
    const repository = new PassengerFareRepository(this.database);
    const fares = new PassengerFareService(
      repository,
      this.accounts,
      geo as unknown as GeoService,
      areas,
    );
    return { fares, repository, areas, areaRepository, geo };
  }

  authServices() {
    const pepper = "public-qa-otp-pepper-no-real-provider-or-deployment";
    const lineSecret = "public-qa-line-secret-not-a-real-provider-credential";
    const facebookSecret =
      "public-qa-facebook-secret-not-a-real-provider-credential";
    for (const [name, value] of Object.entries({
      GOOGLE_OAUTH_CLIENT_ID: "qa-google-client",
      GOOGLE_OAUTH_CLIENT_SECRET: "public-qa-google-secret",
      LINE_CHANNEL_ID: "qa-line-client",
      LINE_CHANNEL_SECRET: lineSecret,
      FACEBOOK_APP_ID: "qa-facebook-app",
      FACEBOOK_APP_SECRET: facebookSecret,
      FACEBOOK_DATA_DELETION_STATUS_ORIGIN: "https://qa-api.example.invalid",
      OAUTH_REDIRECT_ALLOWLIST: ["google", "line", "facebook"]
        .map((p) => `https://ride.smarttransport.tw/auth/callback/${p}`)
        .join(","),
    }))
      vi.stubEnv(name, value);
    const deliveries: {
      provider: "phone" | "email";
      target: string;
      code: string;
    }[] = [];
    const sms = {
      availability: () => "available" as const,
      sendOtp: vi.fn(async (target: string, code: string) => {
        deliveries.push({ provider: "phone", target, code });
        return { status: "sent" as const };
      }),
    };
    const mail = {
      platformAvailability: () => "available" as const,
      sendPlatformMail: vi.fn(
        async (input: { recipientEmail: string; body: string }) => {
          const code = input.body.match(/[0-9]{6}/)?.[0];
          if (!code)
            throw new Error("OTP mail fixture did not capture a code.");
          deliveries.push({
            provider: "email",
            target: input.recipientEmail,
            code,
          });
          return { status: "sent" as const };
        },
      ),
    };
    const otpOptions = {
      pepper,
      fromEmail: "qa@example.invalid",
      ipHourlyLimit: 20,
      trustedProxyHops: 0,
    };
    const otpRepository = new PassengerOtpRepository(this.database);
    const otp = new PassengerOtpService(
      otpRepository,
      this.accounts,
      mail as unknown as NotificationDeliveryService,
      sms,
      otpOptions,
    );
    const oauthRepository = new PassengerOAuthTransactionRepository(
      this.database,
    );
    const oauth = new PassengerOAuthService(oauthRepository, this.accounts);
    const google = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const grants = new Map<
      string,
      {
        provider: "google" | "line" | "facebook";
        nonce: string;
        challenge: string;
        subject: string;
        wrongNonce?: boolean;
        reject?: boolean;
      }
    >();
    const providerFetch = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        // Mounted HTTP remains a genuine hosted socket. Every external URL is
        // handled here or rejected, never forwarded to a real provider.
        if (url.startsWith("http://127.0.0.1:"))
          return nativeFetch(input, init);
        if (url === GOOGLE_OIDC_ENDPOINTS.jwks)
          return new Response(
            JSON.stringify({
              keys: [
                {
                  ...google.publicKey.export({ format: "jwk" }),
                  kid: "qa-google-signature",
                  alg: "RS256",
                  use: "sig",
                },
              ],
            }),
            { status: 200 },
          );
        const params = new URLSearchParams(init?.body as string);
        if (
          [
            GOOGLE_OIDC_ENDPOINTS.token,
            LINE_OIDC_ENDPOINTS.token,
            `${FACEBOOK_GRAPH_ORIGIN}/oauth/access_token`,
          ].includes(url)
        ) {
          const grant = grants.get(params.get("code") ?? "");
          if (
            !grant ||
            grant.reject ||
            createHash("sha256")
              .update(params.get("code_verifier") ?? "")
              .digest("base64url") !== grant.challenge
          )
            return new Response("qa-invalid-grant", { status: 400 });
          if (grant.provider === "facebook")
            return new Response(
              JSON.stringify({ access_token: `qa-facebook-${grant.subject}` }),
              { status: 200 },
            );
          const now = Math.floor(Date.now() / 1000);
          const payload = {
            iss:
              grant.provider === "google"
                ? "https://accounts.google.com"
                : "https://access.line.me",
            aud:
              grant.provider === "google"
                ? "qa-google-client"
                : "qa-line-client",
            sub: grant.subject,
            nonce: grant.wrongNonce ? "qa-wrong-nonce" : grant.nonce,
            iat: now,
            exp: now + 300,
            name: "QA signed provider",
            email: "qa-provider@example.invalid",
            email_verified: true,
          };
          const id_token =
            grant.provider === "google"
              ? jwt.sign(payload, google.privateKey, {
                  algorithm: "RS256",
                  keyid: "qa-google-signature",
                })
              : jwt.sign(payload, lineSecret, { algorithm: "HS256" });
          return new Response(JSON.stringify({ id_token }), { status: 200 });
        }
        if (url.startsWith(`${FACEBOOK_GRAPH_ORIGIN}/debug_token`)) {
          const parsed = new URL(url);
          const subject =
            parsed.searchParams
              .get("input_token")
              ?.replace("qa-facebook-", "") ?? "";
          return new Response(
            JSON.stringify({
              data: {
                is_valid: true,
                app_id: "qa-facebook-app",
                user_id: subject,
                expires_at: Math.floor(Date.now() / 1000) + 300,
              },
            }),
            { status: 200 },
          );
        }
        if (url.startsWith(`${FACEBOOK_GRAPH_ORIGIN}/me`)) {
          const parsed = new URL(url);
          const access =
            new Headers(init?.headers)
              .get("authorization")
              ?.replace(/^Bearer /, "") ?? "";
          const expected = createHmac("sha256", facebookSecret)
            .update(access)
            .digest("hex");
          if (parsed.searchParams.get("appsecret_proof") !== expected)
            return new Response("qa-invalid-proof", { status: 400 });
          return new Response(
            JSON.stringify({
              id: access.replace("qa-facebook-", ""),
              name: "QA Facebook",
              email: "qa-unverified@example.invalid",
            }),
            { status: 200 },
          );
        }
        throw new Error("An unexpected external provider URL was requested.");
      },
    );
    vi.stubGlobal("fetch", providerFetch);
    const registerGrant = async (
      start: OAuthStartResponse,
      provider: "google" | "line" | "facebook",
      options: {
        subject?: string;
        wrongNonce?: boolean;
        reject?: boolean;
      } = {},
    ) => {
      const row = (
        await this.pool!.query(
          "SELECT * FROM passenger.oauth_transactions WHERE transaction_id=$1",
          [start.transactionId],
        )
      ).rows[0];
      if (!row) throw new Error("Actual OAuth transaction was not persisted.");
      const code = `qa-code-${start.transactionId}`;
      grants.set(code, {
        provider,
        nonce: row.nonce,
        challenge: row.code_challenge,
        subject:
          options.subject ??
          (provider === "facebook" ? "42420001" : `qa-${provider}-subject`),
        ...options,
      });
      return {
        provider,
        code,
        state: start.state,
        transactionId: start.transactionId,
      };
    };
    const lastCode = () => {
      const item = deliveries.at(-1);
      if (!item) throw new Error("No harmless OTP delivery was captured.");
      return item.code;
    };
    const facebookDeletion = new FacebookDataDeletionService(this.accountStore);
    const signedFacebookDeletion = (subject: string) => {
      const payload = Buffer.from(
        JSON.stringify({ algorithm: "HMAC-SHA256", user_id: subject }),
      ).toString("base64url");
      return {
        signed_request: `${createHmac("sha256", facebookSecret).update(payload).digest("base64url")}.${payload}`,
      };
    };
    return {
      otp,
      otpOptions,
      otpRepository,
      oauth,
      oauthRepository,
      providerFetch,
      sms,
      mail,
      deliveries,
      lastCode,
      registerGrant,
      facebookDeletion,
      signedFacebookDeletion,
    };
  }

  /** Barrier on BEGIN of the actual production submission executors. Mutation
   * logs distinguish writes from replay; PIDs never use unrelated pool clients. */
  async concurrentMutations<T>(
    work: () => Promise<T>,
    proveContention = false,
  ) {
    const database = this.database as DiagnosedDatabaseService;
    let arrivals = 0;
    let release!: () => void;
    let fail!: (error: Error) => void;
    const barrier = new Promise<void>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
    const timer = setTimeout(
      () => fail(new Error("Two production transactions did not reach BEGIN.")),
      5000,
    );
    const probe: NonNullable<DiagnosedDatabaseService["probe"]> = {
      sessions: new Set(),
      statements: [],
      proveContention,
      contention: [],
      mutations: [],
      begin: async () => {
        if (++arrivals === 2) release();
        await barrier;
      },
    };
    const databases = [database, ...this.peers];
    for (const service of databases) service.probe = probe;
    try {
      const result = await work();
      const mutations = probe.mutations;
      const sessions = [...probe.sessions];
      const statements = probe.statements;
      const contention = probe.contention;
      process.stdout.write(
        `PAX QA production session provenance ${JSON.stringify({ sessions, statements, contention, mutations })}\n`,
      );
      return { result, sessions, statements, contention, mutations };
    } finally {
      clearTimeout(timer);
      for (const service of databases) service.probe = undefined;
    }
  }

  async receiptState(orderId: string) {
    const queries = {
      ratings: [
        "SELECT * FROM ops.passenger_trip_ratings WHERE order_id=$1",
        [orderId],
      ],
      consents: [
        "SELECT * FROM passenger.rating_consents WHERE order_id=$1",
        [orderId],
      ],
      rideConsents: [
        "SELECT * FROM ops.passenger_ride_rating_consents WHERE order_id=$1",
        [orderId],
      ],
      intakes: [
        "SELECT * FROM passenger.complaints WHERE order_id=$1 ORDER BY case_no",
        [orderId],
      ],
      cases: [
        "SELECT * FROM crm.phase1_complaint_cases WHERE record->>'relatedOrderId'=$1 ORDER BY case_no",
        [orderId],
      ],
      timelines: [
        "SELECT t.* FROM crm.phase1_complaint_timelines t JOIN crm.phase1_complaint_cases c USING(case_no) WHERE c.record->>'relatedOrderId'=$1 ORDER BY entry_id",
        [orderId],
      ],
      summaries: [
        "SELECT * FROM ops.driver_rating_summaries WHERE driver_id='qa-driver'",
        [],
      ],
    } as const;
    return Object.fromEntries(
      await Promise.all(
        Object.entries(queries).map(async ([name, [sql, params]]) => [
          name,
          (await this.pool!.query(sql, [...params])).rows,
        ]),
      ),
    ) as Record<keyof typeof queries, Record<string, any>[]>;
  }

  async state(orderId: string) {
    const charge = await this.charges.withOrder(orderId, (session) =>
      session.load(),
    );
    const billing = await this.pool!.query(
      "SELECT * FROM billing.multi_taxi_passenger_payments WHERE order_id=$1",
      [orderId],
    );
    const journal = await this.pool!.query(
      "SELECT * FROM passenger.payment_idempotency_keys WHERE entity_id=$1 AND operation<>'bind' ORDER BY operation",
      [orderId],
    );
    return { charge, billing: billing.rows[0], journal: journal.rows };
  }
}
