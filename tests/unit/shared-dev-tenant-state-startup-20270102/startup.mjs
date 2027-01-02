// Run from the repo root after building @drts/api. Each case owns a fresh
// clone of the local, migrated tenant_startup database. No API or pg mocks.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { createConnection, createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const { Client } = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
)("pg");
const sha = execFileSync("git", ["rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
const template = new URL(process.env.STARTUP_PROBE_DATABASE_URL);
assert.equal(template.hostname, "127.0.0.1");
assert.equal(template.search, "");
assert.equal(template.pathname, "/tenant_startup");
const scenario = process.argv[2] ?? "transient";
assert(
  [
    "transient",
    "many-users",
    "exhausted",
    "suspended",
    "missing",
    "billing",
    "unconfigured",
  ].includes(scenario),
);
const slow = ["transient", "exhausted", "billing"].includes(scenario);
const permanent = ["exhausted", "missing", "billing", "unconfigured"].includes(
  scenario,
);
const tenantId = "10000000-0000-0000-0000-000000000201";
const actorId = "10000000-0000-0000-0000-000000000901";
const name = "startup_probe_" + randomBytes(8).toString("hex");
const dbUrl = new URL("/" + name, template);
const admin = new Client({
  connectionString: new URL("/postgres", template).href,
});
const db = new Client({ connectionString: dbUrl.href });
// Delay only API traffic. Keep the real driver, server, SQL and pool queue.
const addedRoundTripMs = Number(process.argv[4] ?? 100);
const proxy = createServer((downstream) => {
  const upstream = createConnection(Number(template.port), "127.0.0.1");
  const close = () => {
    downstream.destroy();
    upstream.destroy();
  };
  for (const [source, target, ms] of [
    [downstream, upstream, Math.floor(addedRoundTripMs / 2)],
    [upstream, downstream, Math.ceil(addedRoundTripMs / 2)],
  ]) {
    source.setNoDelay();
    source.on("error", close).on("close", close);
    source.on("data", (chunk) => {
      setTimeout(() => {
        if (!target.destroyed) target.write(chunk);
      }, ms);
    });
  }
});
const reserve = createServer();
reserve.unref();
reserve.listen(0, "127.0.0.1");
await once(reserve, "listening");
const port = String(reserve.address().port);
const origin = "http://127.0.0.1:" + port;
const get = (path) =>
  fetch(origin + path, { signal: AbortSignal.timeout(1500) });
async function checkClosed() {
  for (const path of ["/health", "/api/health"]) {
    await assert.rejects(
      get(path),
      (err) => err.cause?.code === "ECONNREFUSED",
    );
  }
}
async function login(tenant) {
  const response = await fetch(origin + "/api/auth/token", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-actor-type": "tenant_admin",
      "x-actor-id": actorId,
      "x-realm": "tenant",
      "x-tenant-id": tenant,
    },
    body: "{}",
    signal: AbortSignal.timeout(8000),
  });
  const body = await response.json();
  console.log({
    sameTenant: tenant === tenantId,
    http: response.status,
    code: body.error?.code,
  });
  if (tenant !== tenantId || scenario === "suspended") {
    assert.equal(response.status, 401);
    assert.equal(body.error?.code, "TENANT_SESSION_SUBJECT_INVALID");
    assert(!body.token);
    return;
  }
  assert.equal(response.status, 201);
  assert(body.token);
  const session = await fetch(origin + "/api/auth/session", {
    headers: { authorization: "Bearer " + body.token },
    signal: AbortSignal.timeout(8000),
  });
  assert.equal(session.status, 200);
  const { data } = await session.json();
  assert.equal(data.active, true);
  assert.equal(data.identity.tenant_id, tenantId);
  assert(data.identity.roles.includes("tenant_admin"));
  console.log("active tenant_admin session confirmed");
}

let api;
let exited;
let created = false;
let log = "";
await admin.connect();
try {
  await admin.query("CREATE DATABASE " + name + " TEMPLATE tenant_startup");
  created = true;
  await db.connect();
  if (scenario === "suspended") {
    await db.query(
      `UPDATE admin.phase1_tenant_user_roles SET status = 'suspended',
       record = jsonb_set(record, '{status}', '"suspended"') WHERE user_id = $1`,
      [actorId],
    );
  }
  const {
    rows: [row],
  } = await db.query(
    `SELECT status, record->>'status' AS loaded_status
      FROM admin.phase1_tenant_user_roles WHERE tenant_id = $1 AND user_id = $2`,
    [tenantId, actorId],
  );
  assert.equal(row.status, scenario === "suspended" ? "suspended" : "active");
  assert.equal(row.loaded_status, row.status);
  console.log({ sha, scenario, ...row });
  if (scenario === "many-users") {
    const additionalUsers = Number(process.argv[3] ?? 100);
    assert(Number.isSafeInteger(additionalUsers) && additionalUsers > 0);
    assert(Number.isSafeInteger(addedRoundTripMs) && addedRoundTripMs >= 2);
    const { rowCount } = await db.query(
      `INSERT INTO admin.phase1_tenant_user_roles
         (user_id, tenant_id, role_code, status, invited_at, updated_at, record)
       SELECT 'load-' || n, tenant_id, 'tenant_viewer', status, invited_at, updated_at,
         record || jsonb_build_object('userId', 'load-' || n,
           'email', 'load' || n || '@acme.example', 'roleCode', 'tenant_viewer')
       FROM admin.phase1_tenant_user_roles CROSS JOIN generate_series(1, $3::int) AS n
       WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, actorId, additionalUsers],
    );
    assert.equal(rowCount, additionalUsers);
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    dbUrl.port = String(proxy.address().port);
    console.log({ additionalUsers: rowCount, addedRoundTripMs });
  }
  if (scenario === "missing") {
    await db.query(
      "ALTER TABLE admin.phase1_tenant_user_roles RENAME TO unavailable_roles",
    );
  }
  if (slow) {
    await db.query("BEGIN");
    // Block the first six reads. Later reads have to wait for pool checkout.
    await db.query(
      scenario === "billing"
        ? `LOCK TABLE billing.phase1_tenant_billing_profiles, billing.phase1_tenant_invoices,
         billing.phase1_driver_fee_plans, billing.phase1_driver_statements,
         billing.phase1_reimbursement_batches, billing.phase1_reconciliation_issues
         IN ACCESS EXCLUSIVE MODE`
        : `LOCK TABLE admin.phase1_tenant_notification_preferences,
         admin.phase1_tenant_webhook_endpoints, admin.phase1_tenant_webhook_deliveries,
         admin.phase1_tenant_sla_profiles, admin.phase1_partner_channel_entries,
         admin.phase1_partner_ingress_credentials IN ACCESS EXCLUSIVE MODE`,
    );
  }
  const observer = new URL("./observe-checkouts.mjs", import.meta.url);
  reserve.close();
  api = spawn(
    process.execPath,
    ["--import", observer.href, "apps/api/dist/main.js"],
    {
      env: {
        NODE_ENV: "production",
        DRTS_ENV: "development",
        K_SERVICE: "drts-dev-api",
        AUTH_MODE: "explicit",
        API_HOST: "127.0.0.1",
        API_PORT: port,
        DATABASE_POOL_MAX: "6",
        DATABASE_URL: scenario === "unconfigured" ? undefined : dbUrl.href,
        DRTS_CANDIDATE_SHA: sha,
        JWT_SECRET: randomBytes(32).toString("hex"),
        JWT_ISSUER: "drts-local",
        JWT_AUDIENCE: "drts-api",
        CONTROLLED_DOWNLOAD_SIGNING_SECRET: randomBytes(32).toString("hex"),
        MAP_PROVIDER_MODE: "mock",
        MAP_PROVIDER_NAME: "mock",
        MAP_PROVIDER_BACKEND: "mock",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  exited = once(api, "exit");
  for (const stream of [api.stdout, api.stderr])
    stream.on("data", (data) => {
      log += data;
    });
  const deadline = Date.now() + 45000;
  if (slow) {
    for (;;) {
      const {
        rows: [{ blocked }],
      } = await db.query(
        `SELECT count(*)::int AS blocked FROM pg_locks
         WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND NOT granted AND mode = 'AccessShareLock'`,
      );
      if (blocked >= 4) {
        console.log({ blocked });
        break;
      }
      assert(
        Date.now() < deadline && api.exitCode === null,
        "startup reads did not block",
      );
      await delay(50);
    }
    await delay(6100);
    await checkClosed();
    assert.match(
      log,
      /checkout failed \d+ timeout exceeded when trying to connect/,
    );
    console.log("6100 ms under lock, neither health route listening");
    if (!permanent) await db.query("ROLLBACK");
  }
  while (api.exitCode === null && Date.now() < deadline) {
    const response = await get("/health").catch(() => undefined);
    if (response) {
      console.log({
        health: response.status,
        status: (await response.json()).status,
      });
      assert(!permanent, "unready instance accepted traffic");
      assert.equal(response.status, 200);
      await login(tenantId);
      await login("10000000-0000-0000-0000-000000000202");
      const health = await (await get("/api/health")).json();
      assert.equal(health.candidateSha, sha);
      assert.equal(health.service, "api");
      assert.equal(health.status, "ok");
      assert.equal(health.tenantStateReady, true);
      console.log("candidate /api/health confirmed tenantStateReady");
      break;
    }
    await delay(100);
  }
  assert(Date.now() < deadline, "startup timed out");
  if (permanent) {
    assert.equal(api.exitCode, 1);
    assert.match(
      log,
      scenario === "unconfigured"
        ? /Tenant state unavailable at startup/
        : scenario === "missing"
          ? /phase1_tenant_user_roles/
          : /Timed out acquiring a database connection/,
    );
    await checkClosed();
    console.log("startup rejected and both routes unreachable");
  } else {
    assert.equal(api.exitCode, null, "API exited instead of accepting login");
    if (scenario === "many-users") {
      // A missing listen subscription would also avoid pool contention.
      // Confirm that a new viewer actually got a committed identity binding.
      for (;;) {
        const result = await db.query(
          `SELECT 1 FROM iam.identity_role_bindings
           WHERE source_ref LIKE 'tenant_user_role:load-%:role_binding'
             AND role_code = 'tenant_viewer' LIMIT 1`,
        );
        if (result.rowCount) break;
        assert(
          api.exitCode === null && Date.now() < deadline,
          "backfill did not run",
        );
        await delay(100);
      }
      console.log("committed tenant_viewer backfill confirmed");
      assert(
        !log.includes("checkout failed"),
        "role backfill starved the pool",
      );
    }
  }
} finally {
  if (api) {
    if (api.exitCode === null) api.kill("SIGKILL");
    await exited;
  }
  if (proxy.listening) {
    proxy.close();
    await once(proxy, "close");
  }
  const timeouts =
    log.match(/checkout failed \d+ timeout exceeded when trying to connect/g) ??
    [];
  console.log({ timeouts: timeouts.length, first: timeouts[0] });
  for (const line of log
    .split("\n")
    .filter((line) =>
      /during module init:|Timed out acquiring|startup checkout|^Error:|^error:/.test(
        line,
      ),
    )
    .slice(-12))
    console.log(line.slice(0, 280));
  await db.end();
  if (created) await admin.query("DROP DATABASE " + name + " WITH (FORCE)");
  await admin.end();
}
