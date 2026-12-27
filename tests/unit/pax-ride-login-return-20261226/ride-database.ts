import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { PassengerJwtService } from "../../../apps/api/src/common/auth/passenger-jwt.service";
import { DatabaseService } from "../../../apps/api/src/common/db/database.service";
import { MultiTaxiRepository } from "../../../apps/api/src/modules/multi-taxi/multi-taxi.repository";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { PassengerAccountRepository } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.repository";
import { PassengerAccountService } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.service";
import { PaymentPostgresHarness } from "../pax-qa-20261009/payment-postgres-harness";

const requireApi = createRequire(resolve("apps/api/package.json"));
const { Pool } = requireApi("pg") as typeof import("pg");

// The shared QA harness's provisioning requires a hosted psql executable.
// Use one disposable database for this suite, with distinct passenger identities.
export class RideDatabase extends PaymentPostgresHarness {
  private readonly dbName = "ride_login_" + randomUUID().replaceAll("-", "");
  private server?: InstanceType<typeof Pool>;
  private ownsDatabase = false;

  async open() {
    const url = new URL(process.env.PASSENGER_APP_TEST_DATABASE_URL!);
    this.server = new Pool({ connectionString: url.href });
    await this.server.query(`CREATE DATABASE "${this.dbName}"`);
    this.ownsDatabase = true;
    url.pathname = "/" + this.dbName;
    this.pool = new Pool({ connectionString: url.href });
    // Same migration order and content deduplication as db-apply.
    const applied = new Set<string>();
    for (const file of (await readdir("infra/migrations")).sort()) {
      if (!/^V[0-9A-Z]+__.+\.sql$/.test(file)) continue;
      const sql = await readFile("infra/migrations/" + file, "utf8");
      if (!applied.has(sql)) await this.pool.query(sql);
      applied.add(sql);
    }
    this.database = new DatabaseService(this.pool);
    this.taxi = new MultiTaxiRepository(this.database);
    this.owned = new OwnedMobilityRepository(this.database, this.taxi);
    this.accountStore = new PassengerAccountRepository(this.database);
    this.accounts = new PassengerAccountService(
      this.accountStore,
      new PassengerJwtService(),
    );
  }

  async close() {
    try {
      await this.pool?.end();
      if (this.ownsDatabase)
        await this.server!.query(`DROP DATABASE "${this.dbName}"`);
    } finally {
      await this.server?.end();
    }
  }
}
