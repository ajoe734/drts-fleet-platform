/**
 * Private ledger and cleanup of what one run created or set.
 *
 * The browser step only writes the ledger. Cleanup is a separate always-run
 * workflow step, so a failed, timed-out or killed browser step is cleaned by
 * the same code as a successful one.
 */
import { readFile } from "node:fs/promises";
import { persistPrivateJson } from "../owned-referral-business-journey/protocol";
import {
  ARTIFACT_DIRECTORY,
  demand,
  JourneyStop,
  registerLedgerSecrets,
  safeStop,
  SecretGuard,
  type CleanupReceipt,
  type SettingReceipt,
} from "./evidence";
import {
  AREA_ADMIN,
  AREA_DEFINITIONS,
  holds,
  holdsArea,
  openSession,
  PartnerReader,
  SERVICE_PRODUCTS,
  SharedDevClient,
  type Data,
  type SessionRole,
} from "./supply";

/** Holds live credentials. Mode 0600, outside the artifact directory. */
export type Ledger = {
  schema: "shared-dev-noncore-ledger/2";
  runId: string;
  tenantId: string;
  sessions: { role: SessionRole; token: string; sessionId: string | null }[];
  entries: {
    entrySlug: string;
    kind: "fleet" | "airport" | "travel";
    keyId: string | null;
    apiKey: string | null;
    partnerUserRefs: string[];
  }[];
  drivers: { driverId: string }[];
  devices: {
    driverId: string;
    deviceId: string;
    activationToken: string;
    token: string | null;
    refreshToken: string | null;
  }[];
  orders: { orderId: string; bookingId: string; entrySlug: string }[];
  /** Shared settings this run added, each written down before its request. */
  products: {
    serviceProductType: string;
    /** null until the API has named a new record. */
    serviceProductId: string | null;
    /** The whole record as it was; null when none was saved. */
    before: Data | null;
    change: Data;
    /** Read back after the change; null when the run stopped before that. */
    after: Data | null;
  }[];
  areas: { serviceAreaId: string | null; planned: Data }[];
};

export const emptyLedger = (runId: string, tenantId: string): Ledger => ({
  schema: "shared-dev-noncore-ledger/2",
  runId,
  tenantId,
  sessions: [],
  entries: [],
  drivers: [],
  devices: [],
  orders: [],
  products: [],
  areas: [],
});

export class LedgerStore {
  private pending: Promise<void> = Promise.resolve();
  constructor(
    readonly state: Ledger,
    private readonly path: string | null,
  ) {}

  /** Resolves only after the change is on disk. */
  update(change: (state: Ledger) => void): Promise<void> {
    change(this.state);
    this.pending = this.pending.then(() =>
      this.path ? persistPrivateJson(this.path, this.state) : undefined,
    );
    return this.pending;
  }

  static async load(path: string): Promise<LedgerStore | null> {
    let content: string;
    try {
      content = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null; // The run stopped before it created anything.
    }
    const state = JSON.parse(content) as Ledger;
    demand(state.schema === "shared-dev-noncore-ledger/2", "LEDGER_UNREADABLE");
    return new LedgerStore(state, path);
  }
}

type StepResult = "done" | "already_done" | "absent";
const TERMINAL = new Set(["completed", "cancelled"]);
const encode = encodeURIComponent;

/** What the ledger says; the cleanup steps fill in what they read back. */
const settingReceipts = ({ products, areas }: Ledger) => ({
  products: products.map(
    (own): SettingReceipt => ({
      kind: "service_product",
      ref: own.serviceProductType,
      action: own.before ? "enabled" : "created",
      before: own.before,
      during: own.after ?? own.change,
      readback: null,
      restored: false,
      remains: null,
    }),
  ),
  areas: areas.map(
    ({ planned }): SettingReceipt => ({
      kind: "service_area",
      ref: planned.areaCode,
      action: "created",
      before: null,
      during: planned,
      readback: null,
      restored: false,
      remains: null,
    }),
  ),
});

/**
 * Every step runs even when an earlier one failed. A step that fails, or that
 * the budget leaves no time for, makes the whole result "incomplete".
 */
export async function runCleanup(
  client: SharedDevClient,
  ledger: LedgerStore,
  options: { budgetMs?: number; now?: () => number } = {},
): Promise<CleanupReceipt> {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? 8 * 60_000);
  const { state } = ledger;
  const steps: CleanupReceipt["steps"] = [];
  const attempt = async (
    step: string,
    ref: string,
    run: () => Promise<StepResult>,
  ) => {
    for (let tries = 1; ; tries += 1) {
      if (now() >= deadline) {
        steps.push({ step, ref, result: "not_run", code: "CLEANUP_BUDGET" });
        return;
      }
      try {
        steps.push({ step, ref, result: await run() });
        return;
      } catch (error) {
        const stop = safeStop(error, step);
        const transient =
          ["REQUEST_TIMEOUT", "REQUEST_FAILED"].includes(stop.code) ||
          (stop.facts.status ?? 0) >= 500;
        // Each step re-reads before it writes, so one repeat is safe.
        if (transient && tries < 2) continue;
        steps.push({
          step,
          ref,
          result: "failed",
          code: stop.facts.apiCode ?? stop.code,
        });
        return;
      }
    }
  };
  const settings = settingReceipts(state);
  const result = (): CleanupReceipt => ({
    result: steps.some((step) => ["failed", "not_run"].includes(step.result))
      ? "incomplete"
      : "clean",
    steps,
    settings: [...settings.products, ...settings.areas],
  });
  const nothing =
    state.sessions.length + state.entries.length + state.drivers.length === 0;
  if (nothing) return result();

  const active = async (token: string) => {
    const reply = await client.call("api", "/api/auth/session", {
      bearer: token,
      expect: [200, 401],
    });
    return reply.status === 200 && reply.data.active === true;
  };
  const tokens: Partial<Record<SessionRole, string>> = {};
  for (const role of ["admin", "ops"] as const)
    await attempt("session-ready", role, async () => {
      for (const own of state.sessions.filter((item) => item.role === role))
        if (await active(own.token)) {
          tokens[role] = own.token;
          return "already_done";
        }
      tokens[role] = await openSession(client, ledger, role);
      return "done";
    });
  const bearer = (role: "admin" | "ops") => {
    const token = tokens[role];
    demand(token, "CLEANUP_SESSION_MISSING", { stage: role });
    return token;
  };
  const post = async (role: "admin" | "ops", path: string, body: unknown) =>
    (
      await client.call("api", path, {
        method: "POST",
        bearer: bearer(role),
        body,
      })
    ).data;
  const read = async (role: "admin" | "ops", path: string) =>
    (await client.call("api", path, { bearer: bearer(role) })).data;

  // First, so that no order below finds this run's own vehicles again.
  for (const { driverId } of state.drivers)
    await attempt("driver-offline", driverId, async () => {
      await post(
        "admin",
        `/api/regulatory-registry/drivers/${encode(driverId)}/work-state`,
        { workState: "offline" },
      );
      return "done";
    });

  // A page can lose the answer to a booking it created, so ask the entry.
  for (const entry of state.entries) {
    for (const ref of entry.partnerUserRefs)
      await attempt("find-own-orders", entry.entrySlug, async () => {
        const reader = new PartnerReader(
          client,
          {
            entrySlug: entry.entrySlug,
            partnerId: "",
            programId: "",
            apiKey: entry.apiKey ?? "",
          },
          ref,
          state.tenantId,
        );
        const found = (await reader.bookings()).filter(
          (item) => !state.orders.some((own) => own.orderId === item.orderId),
        );
        await ledger.update((current) => {
          for (const item of found)
            current.orders.push({
              orderId: item.orderId,
              bookingId: item.bookingId,
              entrySlug: entry.entrySlug,
            });
        });
        return found.length ? "done" : "already_done";
      });
  }
  for (const own of state.orders)
    await attempt("order-terminal", own.orderId, async () => {
      const path = `/api/orders/${encode(own.orderId)}`;
      const readOwn = async () => {
        const order = await read("ops", path);
        demand(
          order.orderId === own.orderId &&
            order.partnerEntrySlug === own.entrySlug,
          "CLEANUP_ORDER_NOT_OWN",
        );
        return order;
      };
      const reason = "SIM shared dev acceptance cleanup";
      const before = await readOwn();
      if (TERMINAL.has(before.status)) return "already_done";
      let { status } = before;
      if (status !== "exception_hold")
        try {
          await post("ops", `${path}/cancel`, { reason });
        } catch (error) {
          if (
            !(error instanceof JourneyStop) ||
            error.facts.apiCode !== "ORDER_NOT_CANCELABLE"
          )
            throw error;
          // Bookings close for a plain cancel an hour or more before the trip,
          // so this run's never open. Ops takes the vehicle back instead; with
          // no supply left the order goes on hold, and a hold may be cancelled.
          // Once a vehicle is assigned, the API refuses this too. Such an order
          // stays open: finishing a trip nobody drove would be a false record.
          await post("ops", `${path}/redispatch`, {
            reasonCode: "sim_acceptance_cleanup",
            reasonNote: reason,
            idempotencyKey: `${state.runId}-cleanup-${own.orderId}`,
          });
          ({ status } = await readOwn());
        }
      if (status === "exception_hold")
        await post("ops", `${path}/resolve-exception-hold`, {
          resolution: "cancel_order",
          reason,
          traceId: `${state.runId}-cleanup`,
        });
      demand(
        TERMINAL.has((await readOwn()).status),
        "CLEANUP_ORDER_STILL_OPEN",
      );
      return "done";
    });

  for (const device of state.devices)
    await attempt("device-revoked", device.deviceId, async () => {
      // Ends the invitation and whatever device it bound, also when the
      // registration answer was lost.
      const { revoked } = await post(
        "admin",
        "/api/auth/driver/device/invite/revoke",
        { activationToken: device.activationToken },
      );
      demand(revoked === true, "CLEANUP_DEVICE_STILL_ACTIVE");
      if (device.token)
        demand(!(await active(device.token)), "CLEANUP_DEVICE_STILL_ACTIVE");
      // The access token ends by itself after 15 minutes. This one lasts 30
      // days, so only its refusal shows that the device is really gone.
      if (device.refreshToken) {
        const renewal = await client.call(
          "api",
          "/api/auth/driver/device/refresh",
          {
            method: "POST",
            body: {
              deviceId: device.deviceId,
              refreshToken: device.refreshToken,
            },
            expect: [200, 201, 401],
          },
        );
        demand(renewal.status === 401, "CLEANUP_DEVICE_STILL_ACTIVE");
      }
      return "done";
    });

  const entries = "/api/platform-admin/partner-entries";
  const findEntry = async (slug: string) =>
    ((await read("admin", entries)).items as Data[]).find(
      (item) => item.entrySlug === slug,
    );
  for (const { entrySlug } of state.entries) {
    const base = `${entries}/${encode(entrySlug)}`;
    await attempt("credentials-revoked", entrySlug, async () => {
      if (!(await findEntry(entrySlug))) return "absent";
      const open = async () =>
        ((await read("admin", `${base}/credentials`)).items as Data[]).filter(
          (item) => item.status !== "revoked",
        );
      const before = await open();
      // Includes a key whose issue answer was lost.
      for (const { keyId } of before)
        await client.callWithProof(
          `${base}/credentials/${encode(keyId)}/revoke`,
          bearer("admin"),
          "platform:partner-credentials:revoke",
          { revokeReason: "SIM shared dev acceptance complete" },
        );
      demand((await open()).length === 0, "CLEANUP_CREDENTIAL_STILL_ACTIVE");
      return before.length ? "done" : "already_done";
    });
    await attempt("entry-deactivated", entrySlug, async () => {
      const open = (item: Data | undefined) =>
        item?.status === "active" || item?.activeFlag === true;
      const before = await findEntry(entrySlug);
      if (!before) return "absent";
      if (!open(before)) return "already_done";
      await client.callWithProof(
        `${base}/deactivate`,
        bearer("admin"),
        "platform:partner-entries:deactivate",
      );
      demand(!open(await findEntry(entrySlug)), "CLEANUP_ENTRY_STILL_ACTIVE");
      return "done";
    });
  }

  // Shared settings after all access is closed. Each is read first, and one
  // that somebody else has changed since is theirs: it stays, and this fails.
  for (const [index, own] of state.areas.entries()) {
    const receipt = settings.areas[index]!;
    await attempt("area-retired", receipt.ref, async () => {
      const find = async () => {
        const areas: Data[] = (await read("admin", AREA_DEFINITIONS))
          .serviceAreas;
        const found = areas.find((item) =>
          own.serviceAreaId
            ? item.serviceAreaId === own.serviceAreaId
            : item.areaCode === own.planned.areaCode,
        );
        receipt.readback = found ?? null;
        return found;
      };
      const before = await find();
      if (!before) {
        demand(!own.serviceAreaId, "CLEANUP_AREA_NOT_FOUND");
        receipt.restored = true; // The creation never arrived.
        return "absent";
      }
      const retired = before.status === "retired";
      if (!retired) {
        demand(
          holdsArea(before, own.planned),
          "CLEANUP_AREA_CHANGED_BY_OTHERS",
        );
        await post(
          "admin",
          `${AREA_ADMIN}/${encode(before.serviceAreaId)}/retire`,
          { reason: "SIM shared dev acceptance complete" },
        );
        demand(
          (await find())?.status === "retired",
          "CLEANUP_AREA_STILL_ACTIVE",
        );
      }
      receipt.restored = true;
      receipt.remains = "API 不能刪除區域；紀錄已收回並留下";
      return retired ? "already_done" : "done";
    });
  }
  for (const [index, own] of state.products.entries()) {
    const receipt = settings.products[index]!;
    await attempt("product-restored", receipt.ref, async () => {
      const find = async () => {
        const products: Data[] = (await read("admin", SERVICE_PRODUCTS)).items;
        const found = products.find(
          (item) => item.serviceProductType === own.serviceProductType,
        );
        receipt.readback = found ?? null;
        return found;
      };
      const before = await find();
      if (!before) {
        demand(!own.serviceProductId, "CLEANUP_PRODUCT_NOT_FOUND");
        receipt.restored = true; // The creation never arrived.
        return "absent";
      }
      const during = own.after ?? { ...own.before, ...own.change };
      const original = own.before
        ? { active: own.before.active, timing: own.before.timing }
        : { active: false };
      const restored = { ...during, ...original };
      const already = holds(before, restored);
      if (!already) {
        demand(
          holds(before, during) &&
            (!own.after || before.updatedAt === own.after.updatedAt),
          "CLEANUP_PRODUCT_CHANGED_BY_OTHERS",
        );
        await client.call(
          "api",
          `${SERVICE_PRODUCTS}/${encode(before.serviceProductId)}`,
          { method: "PUT", bearer: bearer("admin"), body: original },
        );
        const after = await find();
        demand(after && holds(after, restored), "CLEANUP_PRODUCT_NOT_RESTORED");
      }
      receipt.restored = true;
      if (!own.before)
        receipt.remains = "執行前沒有紀錄；API 不能刪除，紀錄已停用並留下";
      return already ? "already_done" : "done";
    });
  }

  // Admin last: the steps above need it.
  for (const role of ["tenant", "ops", "admin"] as const)
    for (const own of state.sessions.filter((item) => item.role === role))
      await attempt("session-revoked", role, async () => {
        const reply = await client.call("api", "/api/auth/session", {
          bearer: own.token,
          expect: [200, 401],
        });
        if (reply.data.active !== true) return "already_done";
        await client.call("api", "/api/auth/sessions/revoke", {
          method: "POST",
          bearer: own.token,
          body: {
            sessionId: own.sessionId ?? reply.data.identity?.sessionId,
          },
        });
        demand(!(await active(own.token)), "CLEANUP_SESSION_STILL_ACTIVE");
        return "done";
      });
  return result();
}

export function clientFromEnvironment(
  secrets: SecretGuard,
  purpose: "journey" | "cleanup",
): SharedDevClient {
  const missing: string[] = [];
  const env = (name: string) => {
    const value = process.env[name]?.trim() ?? "";
    if (!value) missing.push(name);
    return value;
  };
  const roles = ["API", "ADMIN", "OPS", "PARTNER", "TENANT"] as const;
  const values = (suffix: string) => {
    const [api, admin, ops, partner, tenant] = roles.map((role) =>
      env(`NONCORE_${role}_${suffix}`),
    ) as [string, string, string, string, string];
    return { api, admin, ops, partner, tenant };
  };
  const origins = values("ORIGIN");
  const tokens = values("ID_TOKEN");
  const runtimeSha = purpose === "journey" ? env("EXPECTED_RUNTIME_SHA") : null;
  demand(missing.length === 0, "ENVIRONMENT_MISSING", { missing });
  return new SharedDevClient(origins, runtimeSha, tokens, { secrets });
}

async function main() {
  const path = process.env.NONCORE_LEDGER_PATH?.trim();
  demand(path, "ENVIRONMENT_MISSING", { missing: ["NONCORE_LEDGER_PATH"] });
  const guard = new SecretGuard();
  const ledger = await LedgerStore.load(path);
  let receipt: CleanupReceipt = { result: "clean", steps: [], settings: [] };
  if (ledger) {
    registerLedgerSecrets(guard, ledger.state);
    try {
      receipt = await runCleanup(
        clientFromEnvironment(guard, "cleanup"),
        ledger,
      );
    } catch (error) {
      const stop = error instanceof JourneyStop ? error.code : "UNEXPECTED";
      const { products, areas } = settingReceipts(ledger.state);
      receipt = {
        result: "incomplete",
        steps: [{ step: "cleanup", ref: "run", result: "failed", code: stop }],
        settings: [...products, ...areas],
      };
    }
  }
  await guard.write(`${ARTIFACT_DIRECTORY}/cleanup.json`, receipt);
  console.log(
    `[noncore] cleanup=${receipt.result} steps=${receipt.steps.length}`,
  );
  for (const step of receipt.steps)
    if (["failed", "not_run"].includes(step.result))
      console.log(`[noncore] ${step.step} ${step.ref} ${step.code}`);
  if (receipt.result !== "clean") process.exitCode = 1;
}

if (process.argv[1]?.endsWith("shared-dev-noncore-journey/cleanup.ts"))
  void main().catch((error: unknown) => {
    console.error(`[noncore] ${safeStop(error, "cleanup").message}`);
    process.exitCode = 1;
  });
