import { randomInt, randomUUID } from "node:crypto";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { Pool, type PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { JwtAuthService } from "../../src/common/auth/jwt-auth.service";
import { DatabaseService } from "../../src/common/db";
import { OpsDispatchEventsService } from "../../src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverDeviceSessionRepository } from "../../src/modules/auth/driver-device-session.repository";
import { DriverDeviceSessionService } from "../../src/modules/auth/driver-device-session.service";
import { DriverOnboardingDeliveryService } from "../../src/modules/driver-onboarding/driver-onboarding-delivery.service";
import { DriverOnboardingOutboxRepository } from "../../src/modules/driver-onboarding/driver-onboarding-outbox.repository";
import type { DriverOnboardingTransport } from "../../src/modules/driver-onboarding/driver-onboarding-transport";
import { DriverProfileRepository } from "../../src/modules/driver-profile/driver-profile.repository";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import { SupplyReviewService } from "../../src/modules/fleet-partner/supply-review.service";
import { SupplySubmissionRepository } from "../../src/modules/fleet-partner/supply-submission.repository";
import { IdentityRepository } from "../../src/modules/identity/identity.repository";
import { RegulatoryRegistryRepository } from "../../src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";

// DRV-ONB-012-DEV-2: the driver onboarding path (approval transaction, delivery
// claim, one-time redemption) on the formal migrated schema (V0140-V0142).
// Hosted CI `product_api_unit` applies the migrations and runs this file; it is
// skipped when DATABASE_URL is absent.
//
// Every service and repository is the production class. Only
// DRIVER_ONBOARDING_TRANSPORT is replaced, so nothing here proves that a mail
// or SMS provider accepted or delivered a message, and none of it counts
// towards the acceptance keys of DRV-ONB-012.

const REVIEWER = "pg-onboarding-reviewer";
const HOUR_MS = 60 * 60 * 1000;

type QueryHook = (sql: string, client: PoolClient) => Promise<void>;
type SendMock = ReturnType<typeof vi.fn<DriverOnboardingTransport["send"]>>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * Stops the COMMIT of the transaction that ran `marker`, so a peer provably
 * overlaps it. Matching the transaction matters: IdentityRepository also
 * commits its default accounts in the background of every new instance.
 */
function commitGate(marker: string) {
  const reached = deferred();
  const opened = deferred();
  let held: PoolClient | null = null;
  const hook: QueryHook = async (sql, client) => {
    if (sql.includes(marker)) held ??= client;
    if (client !== held || sql.trim() !== "COMMIT") return;
    reached.resolve();
    await opened.promise;
  };
  return {
    hook,
    reached: reached.promise,
    open: opened.resolve,
    heldPid: () => (held as unknown as { processID: number }).processID,
  };
}

/** A real pg pool; the hook only observes or delays the production SQL. */
function hookedPool(beforeQuery: QueryHook) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const connect = pool.connect.bind(pool);
  pool.connect = ((callback?: Parameters<typeof connect>[0]) => {
    if (callback) return connect(callback);
    return connect().then((client) => {
      const hooked = Object.create(client) as PoolClient;
      hooked.query = (async (text: string, values?: unknown[]) => {
        await beforeQuery(text, client);
        return client.query(text, values);
      }) as PoolClient["query"];
      return hooked;
    });
  }) as Pool["connect"];
  return pool;
}

describe.skipIf(!process.env.DATABASE_URL)(
  "Driver onboarding approval, delivery and redemption against real PostgreSQL",
  { timeout: 30_000 },
  () => {
    let observer: DatabaseService;
    const databases: DatabaseService[] = [];
    const profileServices: DriverProfileService[] = [];
    const submissionIds: string[] = [];
    const rolledBackDriverIds: string[] = [];

    function track(database: DatabaseService) {
      databases.push(database);
      return database;
    }

    /** One API process: its own connection pool, caches and transport double. */
    function instance(
      options: { hook?: QueryHook; lockTimeoutMs?: number } = {},
    ) {
      const database = track(
        options.hook
          ? new DatabaseService(hookedPool(options.hook))
          : options.lockTimeoutMs
            ? new DatabaseService(
                new Pool({
                  connectionString: process.env.DATABASE_URL,
                  options: `-c lock_timeout=${options.lockTimeoutMs}`,
                }),
              )
            : new DatabaseService(),
      );
      const audit = new AuditNotificationService();
      const profiles = new DriverProfileService(
        audit,
        new DriverProfileRepository(database),
      );
      profileServices.push(profiles);
      const registry = new RegulatoryRegistryService(
        new OpsDispatchEventsService(new EventEmitter2()),
        audit,
        profiles,
        new RegulatoryRegistryRepository(database),
      );
      const sessions = new DriverDeviceSessionService(
        new JwtAuthService(new IdentityRepository(database)),
        profiles,
        new DriverDeviceSessionRepository(database),
        registry,
      );
      const send: SendMock = vi
        .fn<DriverOnboardingTransport["send"]>()
        .mockResolvedValue({ status: "accepted" });
      const delivery = new DriverOnboardingDeliveryService(
        new DriverOnboardingOutboxRepository(database),
        sessions,
        { send },
      );
      const submissions = new SupplySubmissionRepository(database);
      const review = new SupplyReviewService(registry, submissions, delivery);
      return { registry, sessions, send, delivery, submissions, review };
    }
    type Instance = ReturnType<typeof instance>;

    /** A driver submission that has entered review through the real service. */
    async function submissionInReview(app: Instance) {
      const submissionId = randomUUID();
      submissionIds.push(submissionId);
      const now = new Date().toISOString();
      const mobile = `09${String(randomInt(100_000_000)).padStart(8, "0")}`;
      const email = `${submissionId}@driver.example.org`;
      await app.submissions.persistChanges({
        submissions: [
          {
            submissionId,
            fleetPartnerId: `fleet_pg_onboarding_${submissionId}`,
            submissionType: "driver_onboarding",
            status: "submitted",
            revisionNo: 1,
            subjectDriverId: null,
            subjectVehicleId: null,
            submittedBy: "pg-onboarding-fleet-user",
            submittedAt: now,
            reviewStartedBy: null,
            reviewStartedAt: null,
            reviewedBy: null,
            reviewedAt: null,
            reviewReasonCode: null,
            reviewComment: null,
            canonicalDriverId: null,
            canonicalVehicleId: null,
            canonicalContractId: null,
            canonicalPolicyId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        driverDrafts: [
          {
            submissionId,
            name: "PG onboarding fixture",
            mobile,
            email,
            professionalDriverLicenseNo: `PG-${submissionId}`,
            professionalDriverLicenseExpiry: "2097-01-01",
            taxiDriverRegistrationNo: `PG-${submissionId}`,
            taxiDriverRegistrationArea: "TPE",
            taxiDriverRegistrationExpiry: "2097-01-01",
            supportedServiceProductCodes: ["taxi_realtime"],
            preferredVehicleSubmissionId: null,
          },
        ],
      });
      const { revisionNo } = await app.review.startSubmissionReview(
        submissionId,
        { expectedRevisionNo: 1, reasonCode: "documents_received" },
        REVIEWER,
      );
      return {
        submissionId,
        mobile,
        email,
        approve: (via: Instance = app, expectedRevisionNo = revisionNo) =>
          via.review.approveSubmission(
            submissionId,
            { expectedRevisionNo, reasonCode: "all_documents_valid" },
            REVIEWER,
          ),
      };
    }

    /** An approved driver, plus the plain proofs the two messages would carry. */
    async function approvedDriver(app: Instance) {
      const pending = await submissionInReview(app);
      const issue = vi.spyOn(app.sessions, "issueOnboardingInvitation");
      const approved = await pending.approve();
      const issued = await issue.mock.results[0]!.value;
      issue.mockRestore();
      return {
        ...pending,
        driverId: approved.canonicalDriverId!,
        invitationId: issued.invitation.invitationId as string,
        proofs: {
          short_code: {
            registrationCode: issued.registrationCode as string,
            registrationContact: pending.mobile,
          },
          activation_link: {
            activationToken: issued.activationToken as string,
          },
        },
      };
    }

    async function deliveries(submissionId: string) {
      const { rows } = await observer.query<{
        delivery_id: string;
        invitation_id: string | null;
        channel: string;
        status: string;
        reason_code: string | null;
        attempt_count: number;
        masked_recipient: string | null;
        encrypted_payload: string | null;
        lease_id: string | null;
        retry_in_seconds: number | null;
      }>(
        `SELECT delivery_id, invitation_id, channel, status, reason_code,
                attempt_count, masked_recipient, encrypted_payload, lease_id,
                extract(epoch FROM next_attempt_at - now())::float8 AS retry_in_seconds
         FROM fleet.driver_onboarding_deliveries
         WHERE submission_id = $1 ORDER BY channel`,
        [submissionId],
      );
      return rows;
    }

    async function count(sql: string, value: string) {
      const { rows } = await observer.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM ${sql}`,
        [value],
      );
      return rows[0]!.total;
    }
    const invitationCount = (driverId: string) =>
      count("iam.driver_device_invitations WHERE driver_id = $1", driverId);
    const bindingCount = (driverId: string) =>
      count("iam.driver_device_bindings WHERE driver_id = $1", driverId);

    async function submissionState(submissionId: string) {
      const { rows } = await observer.query<{
        status: string;
        revision_no: number;
        canonical_driver_id: string | null;
      }>(
        `SELECT status, revision_no, canonical_driver_id
         FROM fleet.supply_submissions WHERE submission_id = $1`,
        [submissionId],
      );
      return rows[0]!;
    }

    /** Waits until PostgreSQL reports a session waiting for a lock of `pid`. */
    async function expectOneSessionBlockedBy(pid: number) {
      await expect
        .poll(
          async () => {
            const { rows } = await observer.query<{ blocked: number }>(
              `SELECT count(*)::int AS blocked FROM pg_stat_activity
               WHERE $1::int = ANY(pg_blocking_pids(pid))`,
              [pid],
            );
            return rows[0]!.blocked;
          },
          { timeout: 5_000 },
        )
        .toBe(1);
    }

    beforeEach(async () => {
      vi.stubEnv("DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED", "true");
      vi.stubEnv("DRIVER_ONBOARDING_DELIVERY_KEY", "5a".repeat(32));
      vi.stubEnv(
        "DRIVER_ONBOARDING_CODE_PEPPER",
        "synthetic-driver-onboarding-delivery-pg-pepper",
      );
      vi.stubEnv(
        "JWT_SECRET",
        "synthetic-driver-onboarding-delivery-pg-jwt-secret",
      );
      observer = track(new DatabaseService());
      // drain() claims due rows of the whole table. Refuse to run where that
      // would consume deliveries this file did not create.
      const foreign = await observer.query<{ submission_id: string }>(
        `SELECT DISTINCT submission_id FROM fleet.driver_onboarding_deliveries
         WHERE status IN ('queued', 'sending')`,
      );
      expect(foreign.rows, "pending deliveries owned by someone else").toEqual(
        [],
      );
    });

    afterEach(async () => {
      try {
        const { rows } = await observer.query<{ driver_id: string }>(
          `SELECT canonical_driver_id AS driver_id FROM fleet.supply_submissions
           WHERE submission_id = ANY($1::uuid[]) AND canonical_driver_id IS NOT NULL`,
          [submissionIds],
        );
        const driverIds = [
          ...rows.map((row) => row.driver_id),
          ...rolledBackDriverIds,
        ];
        // Device binding summaries are written in the background; wait for them
        // so that a late write cannot recreate a row deleted below.
        for (const profiles of profileServices) {
          for (const driverId of driverIds) {
            await profiles.prepareProfileAuthority(driverId);
          }
        }
        for (const table of [
          "iam.driver_refresh_families",
          "iam.driver_device_bindings",
          "iam.driver_device_invitations",
          "ops.phase1_driver_profiles",
          "reg.driver_public_registration_credentials",
          "reg.phase1_registry_drivers",
        ]) {
          await observer.query(
            `DELETE FROM ${table} WHERE driver_id = ANY($1::text[])`,
            [driverIds],
          );
        }
        for (const table of [
          "iam.identity_sessions",
          "iam.identity_principals",
        ]) {
          await observer.query(
            `DELETE FROM ${table} WHERE principal_id = ANY($1::text[])`,
            [driverIds],
          );
        }
        // Drafts and deliveries follow the submission (ON DELETE CASCADE).
        for (const table of [
          "fleet.supply_review_events",
          "fleet.supply_submissions",
        ]) {
          await observer.query(
            `DELETE FROM ${table} WHERE submission_id = ANY($1::uuid[])`,
            [submissionIds],
          );
        }
      } finally {
        vi.unstubAllEnvs();
        submissionIds.length = 0;
        rolledBackDriverIds.length = 0;
        profileServices.length = 0;
        await Promise.all(
          databases.splice(0).map((database) => database.onModuleDestroy()),
        );
      }
    });

    it("commits one invitation with one email and one sms delivery together with the approval", async () => {
      const gate = commitGate("INSERT INTO fleet.driver_onboarding_deliveries");
      const app = instance({ hook: gate.hook });
      const pending = await submissionInReview(app);

      const approval = pending.approve();
      try {
        await gate.reached;
        // Everything is written, nothing is visible before the approval commits.
        expect(await deliveries(pending.submissionId)).toEqual([]);
        expect(await submissionState(pending.submissionId)).toMatchObject({
          status: "in_review",
          canonical_driver_id: null,
        });
      } finally {
        gate.open();
      }
      const driverId = (await approval).canonicalDriverId!;

      expect(await submissionState(pending.submissionId)).toMatchObject({
        status: "approved",
        canonical_driver_id: driverId,
      });
      expect(await invitationCount(driverId)).toBe(1);
      const rows = await deliveries(pending.submissionId);
      expect(rows).toEqual([
        expect.objectContaining({
          channel: "email",
          status: "queued",
          attempt_count: 0,
          masked_recipient: `${pending.email[0]}***@driver.example.org`,
        }),
        expect.objectContaining({
          channel: "sms",
          status: "queued",
          attempt_count: 0,
          masked_recipient: expect.stringContaining("***"),
        }),
      ]);
      expect(new Set(rows.map((row) => row.invitation_id)).size).toBe(1);
      expect(rows[0]!.invitation_id).not.toBeNull();

      // A separate worker process reads the committed rows and hands both
      // channels the same code and link, addressed to the submitted contacts.
      const worker = instance();
      await expect(worker.delivery.drain()).resolves.toEqual({
        enabled: true,
        processed: 2,
        counts: { accepted: 2 },
      });
      const sent = new Map(
        worker.send.mock.calls.map(([channel, , payload]) => [
          channel,
          payload,
        ]),
      );
      expect(sent.get("email")!.recipient).toBe(pending.email);
      expect(sent.get("sms")!.recipient).toBe(`+886${pending.mobile.slice(1)}`);
      expect({ ...sent.get("email"), recipient: null }).toEqual({
        ...sent.get("sms"),
        recipient: null,
      });
      const stored = JSON.stringify(rows);
      for (const secret of [
        pending.email,
        pending.mobile,
        sent.get("sms")!.recipient,
        sent.get("sms")!.activationToken,
      ]) {
        expect(stored).not.toContain(secret);
      }

      const detail = await app.review.getSubmission(pending.submissionId);
      expect(detail.onboardingNotifications).toEqual([
        {
          channel: "email",
          status: "accepted",
          maskedRecipient: rows[0]!.masked_recipient,
          reasonCode: null,
        },
        {
          channel: "sms",
          status: "accepted",
          maskedRecipient: rows[1]!.masked_recipient,
          reasonCode: null,
        },
      ]);
    });

    it("leaves no invitation or delivery after a rollback and adds none on repeated approval", async () => {
      let failing = false;
      let written: { driver_id: string; channel: string }[] = [];
      const app = instance({
        // The review event is the last write of the approval transaction. Read
        // what the transaction already holds, then let PostgreSQL abort it.
        hook: async (sql, client) => {
          if (
            !failing ||
            !sql.includes("INSERT INTO fleet.supply_review_events")
          )
            return;
          failing = false;
          written = (
            await client.query(
              `SELECT i.driver_id, d.channel
               FROM fleet.driver_onboarding_deliveries d
               JOIN iam.driver_device_invitations i USING (invitation_id)
               WHERE d.submission_id = $1 ORDER BY d.channel`,
              [pending.submissionId],
            )
          ).rows;
          await client.query("SELECT 1 / 0");
        },
      });
      const pending = await submissionInReview(app);

      failing = true;
      await expect(pending.approve()).rejects.toMatchObject({ code: "22012" });
      expect(written.map((row) => row.channel)).toEqual(["email", "sms"]);
      const rolledBackDriverId = written[0]!.driver_id;
      rolledBackDriverIds.push(rolledBackDriverId);
      expect(await deliveries(pending.submissionId)).toEqual([]);
      expect(await invitationCount(rolledBackDriverId)).toBe(0);
      expect(
        await count(
          "reg.phase1_registry_drivers WHERE driver_id = $1",
          rolledBackDriverId,
        ),
      ).toBe(0);
      const before = await submissionState(pending.submissionId);
      expect(before).toMatchObject({
        status: "in_review",
        canonical_driver_id: null,
      });
      await expect(app.delivery.drain()).resolves.toMatchObject({
        processed: 0,
      });
      expect(app.send).not.toHaveBeenCalled();

      // Two API instances approve the same revision at once: one wins. The
      // first has written everything but not committed when the second starts,
      // so the second has read "in review" unless the submission row is locked.
      const gate = commitGate("INSERT INTO fleet.driver_onboarding_deliveries");
      const holder = instance({ hook: gate.hook });
      const peer = instance();
      const holding = pending.approve(holder);
      let waiting: typeof holding;
      try {
        await gate.reached;
        waiting = pending.approve(peer);
        waiting.catch(() => undefined);
        await expectOneSessionBlockedBy(gate.heldPid());
      } finally {
        gate.open();
      }
      const attempts = await Promise.allSettled([holding, waiting]);
      const approved = attempts.filter((item) => item.status === "fulfilled");
      expect(approved).toHaveLength(1);
      expect(attempts.find((item) => item.status === "rejected")).toMatchObject(
        {
          reason: { code: "SUBMISSION_REVISION_CONFLICT" },
        },
      );
      const driverId = approved[0]!.value.canonicalDriverId!;
      const committed = await deliveries(pending.submissionId);
      expect(committed.map((row) => row.channel)).toEqual(["email", "sms"]);

      // Resubmitting, with the stale or the current revision, changes nothing.
      await expect(pending.approve(peer)).rejects.toMatchObject({
        code: "SUBMISSION_REVISION_CONFLICT",
      });
      await expect(
        pending.approve(peer, before.revision_no + 1),
      ).rejects.toMatchObject({ code: "INVALID_STATE_TRANSITION" });
      expect(await invitationCount(driverId)).toBe(1);
      expect(
        (await deliveries(pending.submissionId)).map((row) => row.delivery_id),
      ).toEqual(committed.map((row) => row.delivery_id));
    });

    it("hands each due delivery to exactly one of two overlapping database instances", async () => {
      const gate = commitGate("SET status = 'sending'");
      const first = instance({ hook: gate.hook });
      // A claim that waited for the other worker's rows would fail here
      // instead of silently turning the overlap into two sequential claims.
      const second = instance({ lockTimeoutMs: 3_000 });
      // Seven drivers are 14 deliveries: more than one batch of ten.
      const drivers = [];
      for (let index = 0; index < 7; index++) {
        drivers.push(await approvedDriver(second));
      }

      const firstDrain = first.delivery.drain();
      try {
        await gate.reached;
        // The first claim is still uncommitted while the second one completes.
        await expect(second.delivery.drain()).resolves.toMatchObject({
          processed: 4,
          counts: { accepted: 4 },
        });
        expect(first.send).not.toHaveBeenCalled();
      } finally {
        gate.open();
      }
      await expect(firstDrain).resolves.toMatchObject({
        processed: 10,
        counts: { accepted: 10 },
      });

      const rows = (
        await Promise.all(drivers.map((item) => deliveries(item.submissionId)))
      ).flat();
      expect(rows).toHaveLength(14);
      for (const row of rows) {
        expect(row).toMatchObject({
          status: "accepted",
          attempt_count: 1,
          encrypted_payload: null,
          lease_id: null,
        });
      }
      const sentIds = [...first.send.mock.calls, ...second.send.mock.calls].map(
        ([, deliveryId]) => deliveryId,
      );
      expect(sentIds.sort()).toEqual(rows.map((row) => row.delivery_id).sort());

      const again = await Promise.all([
        first.delivery.drain(),
        second.delivery.drain(),
      ]);
      expect(again.map((result) => result.processed)).toEqual([0, 0]);
    });

    it("retries only the channel that failed temporarily", async () => {
      const app = instance();
      const driver = await approvedDriver(app);
      app.send.mockImplementation(async (channel) =>
        channel === "sms"
          ? {
              status: "failed",
              reasonCode: "provider_rejected",
              retryable: true,
            }
          : { status: "accepted" },
      );
      await expect(app.delivery.drain()).resolves.toMatchObject({
        processed: 2,
        counts: { accepted: 1, queued: 1 },
      });
      const [email, sms] = await deliveries(driver.submissionId);
      expect(email).toMatchObject({
        status: "accepted",
        attempt_count: 1,
        encrypted_payload: null,
        retry_in_seconds: null,
      });
      expect(sms).toMatchObject({
        status: "queued",
        reason_code: "provider_rejected",
        attempt_count: 1,
        encrypted_payload: expect.stringMatching(/^v1\./),
        lease_id: null,
      });
      expect(sms!.retry_in_seconds).toBeGreaterThan(30);
      expect(sms!.retry_in_seconds).toBeLessThanOrEqual(60);

      // Not due yet: the backoff is enforced by the stored timestamp.
      await expect(app.delivery.drain()).resolves.toMatchObject({
        processed: 0,
      });
      await observer.query(
        `UPDATE fleet.driver_onboarding_deliveries
         SET next_attempt_at = now() - interval '1 second' WHERE delivery_id = $1`,
        [sms!.delivery_id],
      );
      app.send.mockResolvedValue({ status: "accepted" });
      await expect(app.delivery.drain()).resolves.toMatchObject({
        processed: 1,
        counts: { accepted: 1 },
      });

      expect(app.send.mock.calls.map(([channel]) => channel).sort()).toEqual([
        "email",
        "sms",
        "sms",
      ]);
      const smsPayloads = app.send.mock.calls
        .filter(([channel]) => channel === "sms")
        .map(([, , payload]) => payload);
      expect(smsPayloads[1]).toEqual(smsPayloads[0]);
      expect(await deliveries(driver.submissionId)).toEqual([
        email,
        expect.objectContaining({
          status: "accepted",
          reason_code: null,
          attempt_count: 2,
          encrypted_payload: null,
        }),
      ]);
    });

    it("keeps an unknown provider outcome uncertain without blocking the other channel", async () => {
      const app = instance();
      const driver = await approvedDriver(app);
      app.send.mockImplementation(async (channel) => {
        if (channel === "sms") throw new Error("connection reset after send");
        return { status: "accepted" };
      });
      await expect(app.delivery.drain()).resolves.toMatchObject({
        processed: 2,
        counts: { accepted: 1, uncertain: 1 },
      });
      await expect(app.delivery.drain()).resolves.toMatchObject({
        processed: 0,
      });
      expect(app.send).toHaveBeenCalledTimes(2);
      expect(await deliveries(driver.submissionId)).toEqual([
        expect.objectContaining({ channel: "email", status: "accepted" }),
        expect.objectContaining({
          channel: "sms",
          status: "uncertain",
          reason_code: "acknowledgement_unknown",
          encrypted_payload: null,
        }),
      ]);
    });

    it("turns an expired lease uncertain, clears its payload and never sends it again", async () => {
      const stalled = instance();
      const driver = await approvedDriver(stalled);
      const bothSending = deferred();
      const provider = deferred();
      stalled.send.mockImplementation(async () => {
        if (stalled.send.mock.calls.length === 2) bothSending.resolve();
        await provider.promise;
        return { status: "accepted" };
      });
      const stalledDrain = stalled.delivery.drain();
      const recovery = instance();
      const uncertain = ["email", "sms"].map((channel) =>
        expect.objectContaining({
          channel,
          status: "uncertain",
          reason_code: "acknowledgement_unknown",
          attempt_count: 1,
          encrypted_payload: null,
          lease_id: null,
        }),
      );
      try {
        await bothSending.promise;
        for (const row of await deliveries(driver.submissionId)) {
          expect(row).toMatchObject({
            status: "sending",
            lease_id: expect.any(String),
            encrypted_payload: expect.stringMatching(/^v1\./),
          });
        }
        // A live lease is not taken over.
        await expect(recovery.delivery.drain()).resolves.toMatchObject({
          processed: 0,
        });
        expect(
          (await deliveries(driver.submissionId)).map((row) => row.status),
        ).toEqual(["sending", "sending"]);

        await observer.query(
          `UPDATE fleet.driver_onboarding_deliveries
           SET lease_expires_at = now() - interval '1 second'
           WHERE submission_id = $1`,
          [driver.submissionId],
        );
        await expect(recovery.delivery.drain()).resolves.toMatchObject({
          processed: 0,
        });
        expect(await deliveries(driver.submissionId)).toEqual(uncertain);
      } finally {
        provider.resolve();
      }

      // The late acknowledgement of the lost lease does not rewrite the row.
      await expect(stalledDrain).resolves.toMatchObject({
        processed: 0,
        counts: {},
      });
      await recovery.delivery.drain();
      expect(await deliveries(driver.submissionId)).toEqual(uncertain);
      expect(stalled.send).toHaveBeenCalledTimes(2);
      expect(recovery.send).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: "the invitation has expired",
        status: "expired",
        reasonCode: "invitation_expired",
        refusal: "DRIVER_REGISTRATION_INVALID",
        invalidate: async (
          _app: Instance,
          driver: Awaited<ReturnType<typeof approvedDriver>>,
        ) => {
          const past = new Date(Date.now() - HOUR_MS).toISOString();
          await observer.query(
            `UPDATE iam.driver_device_invitations
             SET expires_at = $2::timestamptz,
                 record = jsonb_set(record, '{expiresAt}', to_jsonb($3::text))
             WHERE invitation_id = $1`,
            [driver.invitationId, past, past],
          );
          await observer.query(
            `UPDATE fleet.driver_onboarding_deliveries
             SET expires_at = $2::timestamptz WHERE submission_id = $1`,
            [driver.submissionId, past],
          );
        },
      },
      {
        name: "the driver is suspended",
        status: "skipped",
        reasonCode: "invitation_ineligible",
        refusal: "DRIVER_AUTH_SUSPENDED",
        invalidate: (app: Instance, driver: { driverId: string }) =>
          app.registry.updateDriverLifecycle(driver.driverId, {
            lifecycleStatus: "suspended",
          }),
      },
      {
        name: "the professional licence is no longer valid",
        status: "skipped",
        reasonCode: "invitation_ineligible",
        refusal: "DRIVER_CERT_INVALID",
        invalidate: (app: Instance, driver: { driverId: string }) =>
          app.registry.updateDriverLifecycle(driver.driverId, {
            lifecycleStatus: "active",
            professionalDriverLicenseExpiry: "2020-01-01",
          }),
      },
    ])(
      "marks queued deliveries $status and redeems neither proof when $name",
      async ({ status, reasonCode, refusal, invalidate }) => {
        const app = instance();
        const driver = await approvedDriver(app);
        await invalidate(app, driver);

        // The worker only knows what PostgreSQL holds.
        const worker = instance();
        await worker.delivery.drain();
        expect(worker.send).not.toHaveBeenCalled();
        const closed = ["email", "sms"].map((channel) =>
          expect.objectContaining({
            channel,
            status,
            reason_code: reasonCode,
            encrypted_payload: null,
          }),
        );
        expect(await deliveries(driver.submissionId)).toEqual(closed);
        await expect(worker.delivery.drain()).resolves.toMatchObject({
          processed: 0,
        });
        expect(worker.send).not.toHaveBeenCalled();
        expect(await deliveries(driver.submissionId)).toEqual(closed);

        for (const proof of Object.values(driver.proofs)) {
          await expect(
            worker.sessions.register({
              ...proof,
              deviceId: `pg-refused-${randomUUID()}`,
            }),
          ).rejects.toMatchObject({ code: refusal });
        }
        expect(await bindingCount(driver.driverId)).toBe(0);
      },
    );

    it.each([
      { winner: "short_code", loser: "activation_link" },
      { winner: "activation_link", loser: "short_code" },
    ] as const)(
      "redeems an invitation once when $winner and $loser overlap",
      async ({ winner, loser }) => {
        const gate = commitGate("INSERT INTO iam.driver_device_invitations");
        const first = instance({ hook: gate.hook });
        const second = instance();
        const driver = await approvedDriver(second);
        const register = (app: Instance, proof: typeof winner | typeof loser) =>
          app.sessions.register({
            ...driver.proofs[proof],
            deviceId: `pg-${proof}-${randomUUID()}`,
          });

        const winning = register(first, winner);
        let losing: Promise<unknown>;
        try {
          await gate.reached;
          losing = register(second, loser);
          losing.catch(() => undefined);
          // The two proofs take different advisory locks, so only the
          // invitation row can make the second redemption wait for the first.
          await expectOneSessionBlockedBy(gate.heldPid());
        } finally {
          gate.open();
        }

        const session = await winning;
        expect(session.driverId).toBe(driver.driverId);
        await expect(losing).rejects.toMatchObject({
          code: "DRIVER_REGISTRATION_INVALID",
        });
        // Neither proof works again after the race.
        for (const proof of [winner, loser]) {
          await expect(register(second, proof)).rejects.toMatchObject({
            code: "DRIVER_REGISTRATION_INVALID",
          });
        }

        const { rows } = await observer.query<{
          status: string;
          bound_binding_id: string | null;
        }>(
          `SELECT status, record->>'boundBindingId' AS bound_binding_id
           FROM iam.driver_device_invitations WHERE driver_id = $1`,
          [driver.driverId],
        );
        expect(rows).toEqual([
          { status: "used", bound_binding_id: session.bindingId },
        ]);
        expect(await bindingCount(driver.driverId)).toBe(1);
        expect(
          await count(
            "iam.driver_refresh_families WHERE driver_id = $1",
            driver.driverId,
          ),
        ).toBe(1);
      },
    );
  },
);
