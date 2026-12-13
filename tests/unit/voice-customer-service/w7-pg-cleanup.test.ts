import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

let createW7PgHarness: typeof import("../../integration/voice-customer-service/w7-handoff-recovery/harness").createW7PgHarness;

const adminUrl = "postgresql://w7.invalid/w7_admin";
const events: string[] = [];
const failures = new Map<string, Error>();

// Pool.end() can resolve before its clients emit end. Model both an early
// disconnect and two outstanding connections, without opening any sockets.
class TestPool extends EventEmitter {
  private readonly name: string;
  private readonly early = new EventEmitter();
  private readonly first = new EventEmitter();
  private readonly last = new EventEmitter();
  private connected = false;
  constructor({ connectionString }: { connectionString: string }) {
    super();
    this.name = connectionString === adminUrl ? "admin" : "target";
  }

  async query(sql: string) {
    if (!this.connected) {
      this.connected = true;
      for (const client of [this.early, this.first, this.last]) {
        this.emit("connect", client);
      }
      this.early.emit("end");
    }
    const step =
      this.name === "target"
        ? "migrate"
        : sql.startsWith("CREATE DATABASE")
          ? "create"
          : "drop";
    if (step === "drop") events.push(sql);
    if (failures.has(step)) throw failures.get(step);
    return { rows: [], rowCount: 0 };
  }

  async end() {
    events.push(this.name + ":pool");
    if (failures.has(this.name)) throw failures.get(this.name);
    if (this.connected) {
      this.first.emit("end");
      setImmediate(() => {
        events.push(this.name + ":last-client");
        this.last.emit("end");
      });
    }
  }
}

beforeAll(async () => {
  // Match the harness's createRequire resolution and restore pg immediately.
  const pg = createRequire(
    new URL("../../../apps/api/package.json", import.meta.url),
  )("pg");
  const original = pg.Pool;
  try {
    pg.Pool = TestPool;
    ({ createW7PgHarness } =
      await import("../../integration/voice-customer-service/w7-handoff-recovery/harness"));
  } finally {
    pg.Pool = original;
  }
}, 60_000);

beforeEach(() => {
  events.length = 0;
  failures.clear();
  vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "original");
  vi.stubEnv("VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS", undefined);
});

afterEach(() => {
  try {
    expect(process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION).toBe("original");
    expect(process.env.VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

const cleanupOrder = [
  "target:pool",
  "target:last-client",
  expect.stringMatching(/^DROP DATABASE IF EXISTS voice_w7_ho_[0-9a-f]{32}$/),
  "admin:pool",
  "admin:last-client",
];

it("waits for every target client before DROP and every admin client before returning", async () => {
  const harness = await createW7PgHarness(adminUrl);
  await harness.close();
  expect(events).toEqual(cleanupOrder);
});

it("runs the same cleanup after a failed migration and preserves the error", async () => {
  const failure = new Error("migration");
  failures.set("migrate", failure);
  await expect(createW7PgHarness(adminUrl)).rejects.toBe(failure);
  expect(events).toEqual(cleanupOrder);
});

it("does not drop a database when creation failed", async () => {
  const failure = new Error("create");
  failures.set("create", failure);
  await expect(createW7PgHarness(adminUrl)).rejects.toBe(failure);
  expect(events).toEqual(["target:pool", "admin:pool", "admin:last-client"]);
});

it("reports both the migration and cleanup errors", async () => {
  const setup = new Error("migration");
  const cleanup = new Error("drop");
  failures.set("migrate", setup);
  failures.set("drop", cleanup);
  await expect(createW7PgHarness(adminUrl)).rejects.toMatchObject({
    cause: setup,
    errors: [setup, cleanup],
  });
  expect(events).toEqual(cleanupOrder);
});

it("skips DROP on target close failure and reports admin close failure too", async () => {
  const target = new Error("target");
  const admin = new Error("admin");
  failures.set("target", target);
  failures.set("admin", admin);
  const harness = await createW7PgHarness(adminUrl);
  await expect(harness.close()).rejects.toMatchObject({
    errors: [target, admin],
  });
  expect(events).toEqual(["target:pool", "admin:pool"]);
});
