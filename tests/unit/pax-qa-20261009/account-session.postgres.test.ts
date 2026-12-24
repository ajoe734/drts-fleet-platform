import { createHash, randomUUID } from "node:crypto";
import { inspect } from "node:util";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PassengerAccountRepository } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.repository";
import { PassengerAccountService } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.service";
import { PassengerJwtService } from "../../../apps/api/src/common/auth/passenger-jwt.service";
import { PassengerPushService } from "../../../apps/api/src/modules/passenger-app/push/passenger-push.service";
import { PassengerPushDevicesRepository } from "../../../apps/api/src/modules/passenger-push-devices/passenger-push-devices.repository";
import { PassengerPushDevicesService } from "../../../apps/api/src/modules/passenger-push-devices/passenger-push-devices.service";
import {
  DiagnosedDatabaseService,
  hostedPaymentEnabled,
  PaymentPostgresHarness,
  accountSigningFixture,
  simulatedE04,
} from "./payment-postgres-harness";

describe.skipIf(!hostedPaymentEnabled)(
  "PAX QA Account session production PostgreSQL",
  () => {
    const h = new PaymentPostgresHarness();
    beforeAll(() => h.open(), 240000);
    beforeEach(async () => {
      accountSigningFixture();
      await h.reset();
    }, 30000);
    afterEach(() => vi.unstubAllEnvs());
    afterAll(() => h.close(), 30000);
    const peer = () =>
      new PassengerAccountService(
        new PassengerAccountRepository(h.peerDatabase()),
        new PassengerJwtService(),
      );
    async function rows(owner: string) {
      const [accounts, identities, sessions] = await Promise.all([
        h.pool!.query(
          "SELECT * FROM passenger.accounts WHERE drts_passenger_id=$1",
          [owner],
        ),
        h.pool!.query(
          "SELECT * FROM passenger.logins WHERE drts_passenger_id=$1 ORDER BY identity_id",
          [owner],
        ),
        h.pool!.query(
          "SELECT * FROM passenger.sessions WHERE drts_passenger_id=$1 ORDER BY session_id",
          [owner],
        ),
      ]);
      return {
        account: accounts.rows[0],
        identities: identities.rows,
        sessions: sessions.rows,
      };
    }

    it("same verified identity coalesces through two actual transactions without merging matching email attributes", async () => {
      const other = peer();
      const subject = `qa-${randomUUID()}`;
      const { result, sessions, contention } = await h.concurrentMutations(
        () =>
          Promise.all(
            [h.accounts, other].map((service) =>
              service.findOrCreateByIdentity("google", subject, {
                verifiedEmail: "qa-shared@example.invalid",
              }),
            ),
          ),
        true,
      );
      expect(result[0]!.drtsPassengerId).toBe(result[1]!.drtsPassengerId);
      expect(new Set(sessions).size).toBe(2);
      expect(contention).toHaveLength(1);
      expect((await rows(result[0]!.drtsPassengerId)).identities).toHaveLength(
        1,
      );
      const separate = await other.findOrCreateByIdentity("line", subject, {
        verifiedEmail: "qa-shared@example.invalid",
      });
      expect(separate.drtsPassengerId).not.toBe(result[0]!.drtsPassengerId);
    });

    it("two accounts competing to link one identity have exactly one durable owner", async () => {
      const a = await h.authenticatedAccount();
      const b = await h.authenticatedAccount();
      const other = peer();
      const subject = `qa-link-${randomUUID()}`;
      const { result, sessions, contention } = await h.concurrentMutations(
        () =>
          Promise.allSettled([
            h.accounts.linkIdentity(a.identity, "google", subject),
            other.linkIdentity(b.identity, "google", subject),
          ]),
        true,
      );
      expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(result.filter((r) => r.status === "rejected")).toHaveLength(1);
      const failure = result.find(
        (r) => r.status === "rejected",
      ) as PromiseRejectedResult;
      expect(failure.reason).toMatchObject({ code: "conflict" });
      expect(new Set(sessions).size).toBe(2);
      expect(contention).toHaveLength(1);
      expect(
        (
          await h.pool!.query(
            "SELECT * FROM passenger.logins WHERE provider='google' AND subject=$1",
            [subject],
          )
        ).rows,
      ).toHaveLength(1);
    });

    it("concurrent last-two unlink operations preserve one identity under the real account lock", async () => {
      const f = await h.authenticatedAccount();
      const other = peer();
      await h.accounts.linkIdentity(f.identity, "google", "qa-second-login");
      const identities = (await rows(f.owner)).identities;
      const { result, sessions } = await h.concurrentMutations(() =>
        Promise.allSettled(
          identities.map((identity, i) =>
            (i ? other : h.accounts).unlinkIdentity(
              f.identity,
              identity.identity_id,
            ),
          ),
        ),
      );
      expect(new Set(sessions).size).toBe(2);
      expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(
        (result.find((r) => r.status === "rejected") as PromiseRejectedResult)
          .reason,
      ).toMatchObject({ code: "last_identity_error" });
      expect((await rows(f.owner)).identities).toHaveLength(1);
    });

    it("refresh preserves absolute expiry and concurrent reuse revokes the entire issued family", async () => {
      const f = await h.authenticatedAccount();
      const other = peer();
      const before = (await rows(f.owner)).sessions[0]!;
      const first = await h.accounts.refresh(f.session.refreshToken);
      const rotated = await rows(f.owner);
      expect(rotated.sessions).toHaveLength(2);
      expect(
        rotated.sessions.every(
          (s) => s.expires_at.getTime() === before.expires_at.getTime(),
        ),
      ).toBe(true);
      expect(
        rotated.sessions.filter((s) => !s.consumed_at && !s.revoked_at),
      ).toHaveLength(1);
      const { result, sessions } = await h.concurrentMutations(() =>
        Promise.allSettled(
          [h.accounts, other].map((service) =>
            service.refresh(first.refreshToken),
          ),
        ),
      );
      expect(new Set(sessions).size).toBe(2);
      expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(
        (result.find((r) => r.status === "rejected") as PromiseRejectedResult)
          .reason,
      ).toMatchObject({ code: "invalid_grant" });
      expect(
        (await rows(f.owner)).sessions.every(
          (s) => s.revoked_at && s.revocation_reason === "refresh_reuse",
        ),
      ).toBe(true);
      const issued = (
        result.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{
          accessToken: string;
        }>
      ).value;
      expect(
        await h.accounts.authenticateAccessToken(issued.accessToken),
      ).toBeNull();
    });

    it("logout of a consumed generation and logoutAll durably revoke current families", async () => {
      const f = await h.authenticatedAccount();
      const second = await h.accounts.issueSession(f.owner);
      const rotated = await h.accounts.refresh(f.session.refreshToken);
      await h.accounts.logout(f.session.refreshToken);
      expect(
        await h.accounts.authenticateAccessToken(rotated.accessToken),
      ).toBeNull();
      const active = await h.accounts.authenticateAccessToken(
        second.accessToken,
      );
      expect(active).not.toBeNull();
      await h.accounts.logoutAll(active);
      expect(
        await h.accounts.authenticateAccessToken(second.accessToken),
      ).toBeNull();
      expect((await rows(f.owner)).sessions.every((s) => s.revoked_at)).toBe(
        true,
      );
    });

    it("expired family rejects refresh and access authentication against actual stored rows", async () => {
      const f = await h.authenticatedAccount();
      await h.pool!.query(
        "UPDATE passenger.sessions SET created_at=now()-interval '2 days', expires_at=now()-interval '1 day' WHERE drts_passenger_id=$1",
        [f.owner],
      );
      await expect(
        h.accounts.refresh(f.session.refreshToken),
      ).rejects.toMatchObject({ code: "invalid_grant" });
      expect(
        await h.accounts.authenticateAccessToken(f.session.accessToken),
      ).toBeNull();
    });

    it("removed identity cannot issue a verified-identity session and deleted account cannot issue any session", async () => {
      const f = await h.authenticatedAccount();
      await h.accounts.linkIdentity(
        f.identity,
        "google",
        "qa-surviving-identity",
      );
      const login = (await rows(f.owner)).identities.find(
        (row) => row.provider === "email",
      )!;
      await h.accounts.unlinkIdentity(f.identity, login.identity_id);
      const before = await rows(f.owner);
      await expect(
        h.accounts.issueSession(f.owner, "", {
          provider: "email",
          subject: f.subject,
        }),
      ).rejects.toMatchObject({ code: "unauthorized" });
      expect(await rows(f.owner)).toEqual(before);
      await h.accounts.deleteAccount(f.identity);
      await expect(h.accounts.issueSession(f.owner)).rejects.toMatchObject({
        code: "unauthorized",
      });
    });

    it("session issuance versus account deletion serializes on actual mutation clients and leaves no live family", async () => {
      const f = await h.authenticatedAccount();
      const other = peer();
      const { result, sessions } = await h.concurrentMutations(() =>
        Promise.allSettled([
          other.issueSession(f.owner, "", {
            provider: "email",
            subject: f.subject,
          }),
          h.accounts.deleteAccount(f.identity),
        ]),
      );
      expect(new Set(sessions).size).toBe(2);
      expect(result[1]!.status).toBe("fulfilled");
      expect((await rows(f.owner)).account.status).toBe("deleted");
      expect((await rows(f.owner)).sessions.every((s) => s.revoked_at)).toBe(
        true,
      );
      if (result[0]!.status === "fulfilled")
        expect(
          await h.accounts.authenticateAccessToken(
            result[0]!.value.accessToken,
          ),
        ).toBeNull();
      else expect(result[0]!.reason).toMatchObject({ code: "unauthorized" });
    });

    it("verified issuance versus unlink respects the actual commit order without inventing unlink revocation", async () => {
      const f = await h.authenticatedAccount();
      const other = peer();
      await h.accounts.linkIdentity(f.identity, "google", "qa-survivor");
      const login = (await rows(f.owner)).identities.find(
        (row) => row.provider === "email",
      )!;
      const { result, sessions, statements } = await h.concurrentMutations(() =>
        Promise.allSettled([
          other.issueSession(f.owner, "", {
            provider: "email",
            subject: f.subject,
          }),
          h.accounts.unlinkIdentity(f.identity, login.identity_id),
        ]),
      );
      expect(new Set(sessions).size).toBe(2);
      expect(result[1]!.status).toBe("fulfilled");
      expect(
        (await rows(f.owner)).identities.map((row) => row.provider),
      ).toEqual(["google"]);
      if (result[0]!.status === "fulfilled") {
        const issuingPid = statements.find((row) => row.verb === "INSERT")!.pid;
        expect(statements.filter((row) => row.verb === "COMMIT")[0]!.pid).toBe(
          issuingPid,
        );
        expect(
          await h.accounts.authenticateAccessToken(
            result[0]!.value.accessToken,
          ),
        ).not.toBeNull();
      } else {
        expect(result[0]!.reason).toMatchObject({ code: "unauthorized" });
        expect((await rows(f.owner)).sessions).toHaveLength(1);
      }
    });

    it("real failed identity insertion rolls back the newly-created account", async () => {
      const before = (await h.pool!.query("SELECT * FROM passenger.accounts"))
        .rows;
      await h.pool!.query(
        "ALTER TABLE passenger.logins ADD CONSTRAINT qa_login_failure CHECK(false) NOT VALID",
      );
      await expect(
        h.accounts.findOrCreateByIdentity("google", "qa-failed-signup"),
      ).rejects.toMatchObject({ code: "23514" });
      expect(
        (await h.pool!.query("SELECT * FROM passenger.accounts")).rows,
      ).toEqual(before);
      expect(
        (await h.pool!.query("SELECT * FROM passenger.logins")).rows,
      ).toHaveLength(0);
    });

    it("failed refresh successor insertion rolls back consumption of the original credential", async () => {
      const f = await h.authenticatedAccount();
      const before = await rows(f.owner);
      await h.pool!.query(
        `ALTER TABLE passenger.sessions ADD CONSTRAINT qa_session_failure CHECK(session_id='${before.sessions[0]!.session_id}'::uuid) NOT VALID`,
      );
      await expect(
        h.accounts.refresh(f.session.refreshToken),
      ).rejects.toMatchObject({ code: "23514" });
      expect(await rows(f.owner)).toEqual(before);
      await h.pool!.query(
        "ALTER TABLE passenger.sessions DROP CONSTRAINT qa_session_failure",
      );
      expect(
        (await h.accounts.refresh(f.session.refreshToken)).refreshToken,
      ).not.toBe(f.session.refreshToken);
    });

    it("soft deletion anonymizes PII and sessions while retaining exact quote, trip, billing and receipt records", async () => {
      const f = await h.authenticatedAccount();
      await h.accounts.updateMe(f.identity, {
        displayName: "QA retained user",
        contactPhone: "0900000000",
        contactConsent: true,
      });
      const event = await h.receiptTrip(f.owner);
      const services = await h.receiptServices();
      await services.certificates.writeCompletedTrip({
        ...event,
        e04Snapshot: structuredClone(simulatedE04),
      });
      async function history() {
        return Promise.all(
          [
            "SELECT * FROM passenger.fare_quote_snapshots WHERE drts_passenger_id=$1",
            "SELECT * FROM passenger.booking_histories WHERE drts_passenger_id=$1",
            "SELECT * FROM billing.multi_taxi_passenger_payments WHERE order_id=$1",
            "SELECT * FROM reporting.multi_taxi_electronic_receipts WHERE order_id=$1",
          ].map((sql, i) =>
            h
              .pool!.query(sql, [i < 2 ? f.owner : event.orderId])
              .then((r) => r.rows),
          ),
        );
      }
      const before = await history();
      await h.accounts.deleteAccount(f.identity);
      expect(await history()).toEqual(before);
      const after = await rows(f.owner);
      expect(after.account).toMatchObject({
        status: "deleted",
        display_name: null,
        contact_phone: null,
        verified_email: null,
        contact_consent: false,
      });
      expect(after.identities).toHaveLength(0);
      expect(
        after.sessions.every((row) => row.revoked_at && row.device_ua === null),
      ).toBe(true);
      expect(
        await h.accounts.authenticateAccessToken(f.session.accessToken),
      ).toBeNull();
    });

    it("unpaid deletion refusal rolls back prior revocation and preserves profile, login and finance rows", async () => {
      const f = await h.authenticatedAccount();
      const event = await h.receiptTrip(f.owner, false);
      const before = await rows(f.owner);
      await expect(h.accounts.deleteAccount(f.identity)).rejects.toMatchObject({
        code: "pending_payment_block",
      });
      expect(await rows(f.owner)).toEqual(before);
      expect(
        await h.accounts.authenticateAccessToken(f.session.accessToken),
      ).not.toBeNull();
      expect(
        (
          await h.pool!.query(
            "SELECT order_id FROM passenger.booking_histories WHERE order_id=$1",
            [event.orderId],
          )
        ).rows,
      ).toHaveLength(1);
      expect(before.sessions[0]!.refresh_token_hash).toBe(
        createHash("sha256").update(f.session.refreshToken).digest("hex"),
      );
    });

    async function pushDevicesFor(owner: string) {
      return (
        await h.pool!.query(
          "SELECT device_id, drts_passenger_id, status, status_reason, token, updated_at FROM iam.phase1_passenger_push_devices WHERE drts_passenger_id=$1 ORDER BY device_id",
          [owner],
        )
      ).rows;
    }

    async function waitForAccountLockWaiter() {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const res = await h.pool!.query(
          `SELECT pid FROM pg_stat_activity
           WHERE datname = current_database()
             AND wait_event_type = 'Lock'
             AND query LIKE '%passenger.accounts%'
             AND array_length(pg_blocking_pids(pid), 1) > 0`,
        );
        if (res.rows.length > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(
        "Timed out waiting for concurrent query to block on passenger.accounts row lock.",
      );
    }

    function pushBody(token: string) {
      return {
        platform: "ios" as const,
        provider: "fcm_v1" as const,
        app_id: "com.cctechsupport.drts.passenger",
        app_version: "0.1.0",
        token,
        notification_consent_version: "qa-consent-v1",
      };
    }

    it("account deletion revokes all active push devices in the same transaction while preserving tokens, device history, other passengers, and trip/payment/complaint records", async () => {
      const ownerA = await h.authenticatedAccount();
      const ownerB = await h.authenticatedAccount();
      const devicesRepo = new PassengerPushDevicesRepository(h.database);
      const devicesService = new PassengerPushDevicesService(devicesRepo);
      const pushService = new PassengerPushService(
        h.accounts,
        devicesService,
        h.database,
      );

      const devA1 = await pushService.register(
        ownerA.identity,
        pushBody("qa-token-a1"),
      );
      const devA2 = await pushService.register(
        ownerA.identity,
        pushBody("qa-token-a2"),
      );
      const devARevoked = await pushService.register(
        ownerA.identity,
        pushBody("qa-token-a-revoked"),
      );
      const devAInvalid = await pushService.register(
        ownerA.identity,
        pushBody("qa-token-a-invalid"),
      );
      const devB = await pushService.register(
        ownerB.identity,
        pushBody("qa-token-b"),
      );
      await devicesRepo.revokeDevice(devARevoked.deviceId, "logout");
      await devicesRepo.invalidateDevice(
        devAInvalid.deviceId,
        "provider_invalid",
      );

      const event = await h.receiptTrip(ownerA.owner, true);
      const services = await h.receiptServices();
      await services.certificates.writeCompletedTrip({
        ...event,
        e04Snapshot: structuredClone(simulatedE04),
      });
      await services.passengerComplaints.create(
        ownerA.owner,
        event.orderId,
        {
          rideId: event.orderId,
          category: "service",
          content: "QA complaint retained after deletion",
          contactConsent: true,
        },
        "qa-del-push-complaint",
      );

      const beforeDevicesA = await pushDevicesFor(ownerA.owner);
      const beforeDevicesB = await pushDevicesFor(ownerB.owner);
      const beforeReceipts = await h.receiptState(event.orderId);
      const beforePayments = (
        await h.pool!.query(
          "SELECT * FROM billing.multi_taxi_passenger_payments WHERE order_id=$1",
          [event.orderId],
        )
      ).rows;
      const beforeBookings = (
        await h.pool!.query(
          "SELECT * FROM passenger.booking_histories WHERE drts_passenger_id=$1",
          [ownerA.owner],
        )
      ).rows;

      await h.accounts.deleteAccount(ownerA.identity);

      const afterDevicesA = new Map(
        (await pushDevicesFor(ownerA.owner)).map((row) => [row.device_id, row]),
      );
      expect(afterDevicesA.size).toBe(4);
      for (const [deviceId, token] of [
        [devA1.deviceId, "qa-token-a1"],
        [devA2.deviceId, "qa-token-a2"],
      ] as const) {
        const before = beforeDevicesA.find(
          (row) => row.device_id === deviceId,
        )!;
        const after = afterDevicesA.get(deviceId)!;
        expect(after).toMatchObject({
          status: "revoked",
          status_reason: "account_deleted",
          token,
        });
        expect(new Date(after.updated_at).getTime()).toBeGreaterThanOrEqual(
          new Date(before.updated_at).getTime(),
        );
      }
      expect(afterDevicesA.get(devARevoked.deviceId)).toMatchObject({
        status: "revoked",
        status_reason: "logout",
        token: "qa-token-a-revoked",
      });
      expect(afterDevicesA.get(devAInvalid.deviceId)).toMatchObject({
        status: "invalid",
        status_reason: "provider_invalid",
        token: "qa-token-a-invalid",
      });
      expect(await devicesRepo.resolveActiveDevices(ownerA.owner)).toEqual([]);

      expect(await pushDevicesFor(ownerB.owner)).toEqual(beforeDevicesB);
      expect(
        (await devicesRepo.resolveActiveDevices(ownerB.owner)).map(
          (d) => d.deviceId,
        ),
      ).toEqual([devB.deviceId]);

      expect(await h.receiptState(event.orderId)).toEqual(beforeReceipts);
      expect(
        (
          await h.pool!.query(
            "SELECT * FROM billing.multi_taxi_passenger_payments WHERE order_id=$1",
            [event.orderId],
          )
        ).rows,
      ).toEqual(beforePayments);
      expect(
        (
          await h.pool!.query(
            "SELECT * FROM passenger.booking_histories WHERE drts_passenger_id=$1",
            [ownerA.owner],
          )
        ).rows,
      ).toEqual(beforeBookings);
    });

    it("unpaid deletion refusal rolls back and keeps all passenger push devices active", async () => {
      const f = await h.authenticatedAccount();
      const devicesRepo = new PassengerPushDevicesRepository(h.database);
      const pushService = new PassengerPushService(
        h.accounts,
        new PassengerPushDevicesService(devicesRepo),
        h.database,
      );
      const d1 = await pushService.register(f.identity, pushBody("qa-debt-1"));
      const d2 = await pushService.register(f.identity, pushBody("qa-debt-2"));
      await h.receiptTrip(f.owner, false);
      const before = await pushDevicesFor(f.owner);

      await expect(h.accounts.deleteAccount(f.identity)).rejects.toMatchObject({
        code: "pending_payment_block",
      });

      expect(await pushDevicesFor(f.owner)).toEqual(before);
      expect(
        (await devicesRepo.resolveActiveDevices(f.owner))
          .map((d) => d.deviceId)
          .sort(),
      ).toEqual([d1.deviceId, d2.deviceId].sort());
    });

    it("Facebook data deletion revokes all active push devices only when deleting the last login identity, while multi-identity unlink and ordinary logout keep devices unchanged", async () => {
      const auth = h.authServices();
      const devicesRepo = new PassengerPushDevicesRepository(h.database);
      const pushService = new PassengerPushService(
        h.accounts,
        new PassengerPushDevicesService(devicesRepo),
        h.database,
      );

      // (a) Sole Facebook identity deletion revokes all active push devices.
      const soleSubject = "42420011";
      const soleAccount = await h.accounts.findOrCreateByIdentity(
        "facebook",
        soleSubject,
      );
      const soleSession = await h.accounts.issueSession(
        soleAccount.drtsPassengerId,
        "QA FB UA",
        { provider: "facebook", subject: soleSubject },
      );
      const soleIdentity = await h.accounts.authenticateAccessToken(
        soleSession.accessToken,
      );
      expect(soleIdentity).not.toBeNull();
      await pushService.register(soleIdentity, pushBody("qa-fb-sole-1"));
      await pushService.register(soleIdentity, pushBody("qa-fb-sole-2"));
      await auth.facebookDeletion.delete(
        auth.signedFacebookDeletion(soleSubject),
      );
      const soleAfter = await pushDevicesFor(soleAccount.drtsPassengerId);
      expect(soleAfter).toHaveLength(2);
      for (const row of soleAfter) {
        expect(row).toMatchObject({
          status: "revoked",
          status_reason: "account_deleted",
        });
        expect(row.token).toMatch(/^qa-fb-sole-/);
      }

      // (b) Multi-identity Facebook unlink leaves account and push device active.
      const multi = await h.authenticatedAccount();
      const multiFbSubject = "42420022";
      await h.accounts.linkIdentity(multi.identity, "facebook", multiFbSubject);
      const multiDevice = await pushService.register(
        multi.identity,
        pushBody("qa-fb-multi-1"),
      );
      await auth.facebookDeletion.delete(
        auth.signedFacebookDeletion(multiFbSubject),
      );
      expect((await rows(multi.owner)).account.status).toBe("active");
      expect(await pushDevicesFor(multi.owner)).toEqual([
        expect.objectContaining({
          device_id: multiDevice.deviceId,
          status: "active",
          status_reason: null,
          token: "qa-fb-multi-1",
        }),
      ]);

      // (c) Ordinary logout and logoutAll leave push device active.
      const logoutUser = await h.authenticatedAccount();
      const extraSession = await h.accounts.issueSession(logoutUser.owner);
      const logoutDevice = await pushService.register(
        logoutUser.identity,
        pushBody("qa-logout-device"),
      );
      await h.accounts.logout(extraSession.refreshToken);
      await h.accounts.logoutAll(logoutUser.identity);
      expect(await pushDevicesFor(logoutUser.owner)).toEqual([
        expect.objectContaining({
          device_id: logoutDevice.deviceId,
          status: "active",
          status_reason: null,
          token: "qa-logout-device",
        }),
      ]);
    });

    it("concurrent device registration and account deletion (delete locks account first) rejects registration with 401 unauthorized without token leakage and leaves no active device", async () => {
      const f = await h.authenticatedAccount();
      const rawToken = "qa-race-delete-first-sensitive-token";
      const deleteDb = h.database as DiagnosedDatabaseService;
      const peerAccountDb = h.peerDatabase();
      const peerDeviceDb = h.peerDatabase() as DiagnosedDatabaseService;
      const peerAccounts = new PassengerAccountService(
        new PassengerAccountRepository(peerAccountDb),
        new PassengerJwtService(),
      );
      const peerDevicesRepo = new PassengerPushDevicesRepository(peerDeviceDb);
      const peerPush = new PassengerPushService(
        peerAccounts,
        new PassengerPushDevicesService(peerDevicesRepo),
        peerDeviceDb,
      );

      let releaseDelete!: () => void;
      const deleteHold = new Promise<void>((resolve) => {
        releaseDelete = resolve;
      });
      let deleteLocked!: () => void;
      const deleteLockedPromise = new Promise<void>((resolve) => {
        deleteLocked = resolve;
      });
      let deletePromise: Promise<unknown> | undefined;
      let triggeredDelete = false;
      let observedDeleteLock = false;

      deleteDb.leaseObserver = async (sql) => {
        if (
          !observedDeleteLock &&
          sql.includes("FROM passenger.accounts") &&
          sql.includes("FOR UPDATE")
        ) {
          observedDeleteLock = true;
          deleteLocked();
          await Promise.race([
            deleteHold,
            new Promise<void>((resolve) => setTimeout(resolve, 6000)),
          ]);
        }
      };

      peerDeviceDb.leaseObserver = async (sql) => {
        if (!triggeredDelete && sql.includes("pg_advisory_xact_lock")) {
          triggeredDelete = true;
          deletePromise = h.accounts.deleteAccount(f.identity);
          await Promise.race([
            deleteLockedPromise,
            new Promise<void>((resolve) => setTimeout(resolve, 5000)),
          ]);
        }
      };

      try {
        const registerPromise = peerPush.register(
          f.identity,
          pushBody(rawToken),
        );
        await deleteLockedPromise;
        await waitForAccountLockWaiter();
        releaseDelete();

        const [deleteResult, registerResult] = await Promise.allSettled([
          deletePromise!,
          registerPromise,
        ]);
        expect(deleteResult.status).toBe("fulfilled");
        expect(registerResult.status).toBe("rejected");
        const reason = (registerResult as PromiseRejectedResult).reason;
        expect(reason).toMatchObject({ status: 401, code: "unauthorized" });
        expect(inspect(reason)).not.toContain(rawToken);
        expect((await rows(f.owner)).account.status).toBe("deleted");
        expect(await pushDevicesFor(f.owner)).toEqual([]);
      } finally {
        releaseDelete();
        delete deleteDb.leaseObserver;
        delete peerDeviceDb.leaseObserver;
      }
    });

    it("concurrent device registration and account deletion (register locks account first) commits registration then deletion revokes that device leaving no active device", async () => {
      const f = await h.authenticatedAccount();
      const rawToken = "qa-race-register-first-token";
      const peerAccountDb = h.peerDatabase();
      const peerDeviceDb = h.peerDatabase() as DiagnosedDatabaseService;
      const peerAccounts = new PassengerAccountService(
        new PassengerAccountRepository(peerAccountDb),
        new PassengerJwtService(),
      );
      const peerDevicesRepo = new PassengerPushDevicesRepository(peerDeviceDb);
      const peerPush = new PassengerPushService(
        peerAccounts,
        new PassengerPushDevicesService(peerDevicesRepo),
        peerDeviceDb,
      );

      let releaseRegister!: () => void;
      const registerHold = new Promise<void>((resolve) => {
        releaseRegister = resolve;
      });
      let registerLocked!: () => void;
      const registerLockedPromise = new Promise<void>((resolve) => {
        registerLocked = resolve;
      });
      let deletePromise: Promise<unknown> | undefined;
      let observedAccountLock = false;

      peerDeviceDb.leaseObserver = async (sql) => {
        if (
          !observedAccountLock &&
          sql.includes("FROM passenger.accounts") &&
          sql.includes("FOR UPDATE")
        ) {
          observedAccountLock = true;
          deletePromise = h.accounts.deleteAccount(f.identity);
          registerLocked();
          await Promise.race([
            registerHold,
            new Promise<void>((resolve) => setTimeout(resolve, 6000)),
          ]);
        }
      };

      try {
        const registerPromise = peerPush.register(
          f.identity,
          pushBody(rawToken),
        );
        await registerLockedPromise;
        await waitForAccountLockWaiter();
        releaseRegister();

        const [registerResult, deleteResult] = await Promise.allSettled([
          registerPromise,
          deletePromise!,
        ]);
        expect(registerResult.status).toBe("fulfilled");
        expect(deleteResult.status).toBe("fulfilled");
        const deviceId = (
          registerResult as PromiseFulfilledResult<{ deviceId: string }>
        ).value.deviceId;
        expect((await rows(f.owner)).account.status).toBe("deleted");
        expect(await pushDevicesFor(f.owner)).toEqual([
          expect.objectContaining({
            device_id: deviceId,
            status: "revoked",
            status_reason: "account_deleted",
            token: rawToken,
          }),
        ]);
        expect(await peerDevicesRepo.resolveActiveDevices(f.owner)).toEqual([]);
      } finally {
        releaseRegister();
        delete peerDeviceDb.leaseObserver;
      }
    });
  },
);
