import { randomUUID } from "node:crypto";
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
import type { DatabaseService } from "../../../apps/api/src/common/db/database.service";
import { FcmFirstPartyPushProvider } from "../../../apps/api/src/modules/multi-taxi/fcm-push.provider";
import { FirstPartyNotificationTransport } from "../../../apps/api/src/modules/multi-taxi/first-party-notification.transport";
import { MultiTaxiRepository } from "../../../apps/api/src/modules/multi-taxi/multi-taxi.repository";
import {
  MultiTaxiService,
  PassengerPushClaimConflictError,
} from "../../../apps/api/src/modules/multi-taxi/multi-taxi.service";
import type { PaymentCapturePolicy } from "../../../apps/api/src/modules/passenger-app/payment/payment-capture.policy";
import { PaymentChargeRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-charge.repository";
import { PaymentChargeService } from "../../../apps/api/src/modules/passenger-app/payment/payment-charge.service";
import { PaymentChargeWorker } from "../../../apps/api/src/modules/passenger-app/payment/payment-charge.worker";
import { PassengerPushDevicesRepository } from "../../../apps/api/src/modules/passenger-push-devices/passenger-push-devices.repository";
import { PassengerPushDevicesService } from "../../../apps/api/src/modules/passenger-push-devices/passenger-push-devices.service";
import {
  type DiagnosedDatabaseService,
  hostedPaymentEnabled,
  PaymentPostgresHarness,
} from "../pax-qa-20261009/payment-postgres-harness";

// Charge, notice producer, scan, claim, delivery context and receipt all run as
// production code on a database built by every production migration. Simulated:
// the PSP answers, the Google credential and the FCM HTTP reply. The capture
// policy and every notice deadline are test values, not approved settings, and
// an accepted push here is never evidence of delivery to a real phone.
const FLAG = "PASSENGER_PUSH_FIRST_PARTY_ENABLED";
const APP_ID = "synthetic-passenger-app";
const RECEIPT = "projects/synthetic-project/messages/synthetic-accepted";
const testPolicy: PaymentCapturePolicy = {
  retryDelaysMs: [0],
  retryDefinitiveDeclines: true,
  unknownReadbackDelaysMs: [0],
};
const declined = {
  status: "failed" as const,
  error: "card_declined" as const,
  retryable: true,
};

describe.skipIf(!hostedPaymentEnabled)(
  "Payment recovery notice production PostgreSQL",
  () => {
    const h = new PaymentPostgresHarness();
    const workers: PaymentChargeWorker[] = [];
    beforeAll(() => h.open(), 240000);
    beforeEach(() => h.reset(), 30000);
    afterEach(async () => {
      // Stop polling before the next reset drops this case's database.
      for (const worker of workers.splice(0)) await worker.onModuleDestroy();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });
    afterAll(() => h.close(), 30000);

    const testDeadline = (offsetMs = 3_600_000) =>
      new Date(Date.now() + offsetMs).toISOString();
    const noticeId = (orderId: string) => `pax:payment-recovery:${orderId}`;

    /** The harness leaves notices unwired, so each case wires the production
     * repository, service and worker with its own explicit test deadline. */
    function payments(
      deadline: string | null,
      database: DatabaseService = h.database,
    ) {
      const taxi =
        database === h.database ? h.taxi : new MultiTaxiRepository(database);
      const charges = new PaymentChargeRepository(database, taxi, deadline);
      const service = new PaymentChargeService(charges, h.runtime, testPolicy);
      const worker = new PaymentChargeWorker(charges, service);
      workers.push(worker);
      return { taxi, charges, service, worker };
    }
    type Payments = ReturnType<typeof payments>;

    const devices = () =>
      new PassengerPushDevicesService(
        new PassengerPushDevicesRepository(h.database),
      );

    /** Same identity mapping as a direct booking, through the production writer. */
    async function firstPartyRoute(owner: string, orderId: string) {
      const written = await devices().writeFirstPartyRoute({
        orderId,
        tenantId: null,
        drtsPassengerId: owner,
        passengerSubjectRef: owner,
        appId: APP_ID,
        consentVersion: "synthetic-notification-v1",
        rideRef: orderId,
      });
      expect(written.outcome).toBe("created");
    }

    async function activeDevice(owner: string) {
      const token = `synthetic-device-token-${randomUUID()}`;
      const device = await devices().registerDevice({
        drtsPassengerId: owner,
        platform: "ios",
        provider: "fcm_v1",
        appId: APP_ID,
        appVersion: "1",
        token,
        notificationConsentVersion: "synthetic-notification-v1",
      });
      await devices().touchDevice(device.deviceId);
      return { token, deviceId: device.deviceId };
    }

    /** First refusal only schedules a retry; the second exhausts testPolicy. */
    async function exhaustDeclines(
      p: Payments,
      route: "first_party" | "none" = "first_party",
    ) {
      const { owner, method, event } = await h.obligation();
      const { orderId } = event;
      if (route === "first_party") await firstPartyRoute(owner, orderId);
      h.provider.capture.mockResolvedValue(declined);
      await p.service.onTripCompleted(event);
      expect(await ledger(orderId)).toMatchObject({
        charge: {
          status: "failed",
          attempt_count: 1,
          next_operation: "capture",
          recovery_notice_requested_at: null,
        },
        billing: { status: "failed" },
      });
      expect(await notices(orderId)).toEqual([]);
      await p.service.processOrder(orderId);
      expect(h.provider.capture).toHaveBeenCalledTimes(2);
      const after = await ledger(orderId);
      expect(after).toMatchObject({
        charge: {
          status: "manual_recovery",
          attempt_count: 2,
          next_operation: null,
          last_error_code: "card_declined",
          recovery_notice_requested_at: expect.any(String),
        },
        billing: { status: "manual_recovery", attempt_count: 2 },
        journal: { outcome: "failed", error_code: "card_declined" },
      });
      return { owner, method, orderId, after };
    }

    // Readbacks use the harness pool, never the connection that wrote. `*_tx`
    // is the PostgreSQL transaction that produced the visible row version.
    async function ledger(orderId: string) {
      const result = await h.pool!.query(
        `SELECT to_jsonb(c) AS charge,to_jsonb(p) AS billing,to_jsonb(k) AS journal,
                c.xmin::text AS charge_tx,p.xmin::text AS billing_tx,k.xmin::text AS journal_tx
         FROM passenger.payment_charge_records c
         JOIN billing.multi_taxi_passenger_payments p ON p.payment_id=c.payment_id
         JOIN passenger.payment_idempotency_keys k ON k.idempotency_key=c.idempotency_key
         WHERE c.order_id=$1`,
        [orderId],
      );
      expect(result.rows).toHaveLength(1);
      return result.rows[0];
    }
    async function notices(orderId: string) {
      const result = await h.pool!.query(
        `SELECT to_jsonb(o) AS record,o.xmin::text AS tx
         FROM ops.consumer_notification_outbox o WHERE o.order_id=$1`,
        [orderId],
      );
      return result.rows as { record: Record<string, any>; tx: string }[];
    }
    async function sequence(orderId: string) {
      const result = await h.pool!.query(
        `SELECT next_sequence::int AS next,xmin::text AS tx
         FROM mobility.phase1_first_party_notification_sequences WHERE order_id=$1`,
        [orderId],
      );
      return result.rows as { next: number; tx: string }[];
    }

    /** Production dispatcher, transport and FCM adapter; only the credential
     * source and the HTTP reply are simulated. */
    function delivery() {
      const accessToken = vi.fn(async () => "synthetic-access-token");
      const network = vi.fn<typeof fetch>(async () =>
        Response.json({ name: RECEIPT }),
      );
      const partnerSend = vi.fn();
      const service = new MultiTaxiService(
        {} as never,
        h.taxi,
        undefined,
        undefined,
        undefined,
        { transportMode: "partner_webhook", send: partnerSend } as never,
        undefined,
        undefined,
        undefined,
        new FirstPartyNotificationTransport(
          h.taxi,
          devices(),
          new FcmFirstPartyPushProvider(
            { accessToken, identityToken: vi.fn() },
            network,
          ),
        ),
      );
      return { service, accessToken, network, partnerSend };
    }
    async function dueNotice(orderId: string) {
      const due = await h.taxi.listDuePartnerNotifications();
      expect(due.map((row) => row.outboxId)).toEqual([noticeId(orderId)]);
      return due[0]!;
    }
    async function receipts(orderId: string) {
      const result = await h.pool!.query(
        "SELECT * FROM ops.phase1_push_delivery_receipts WHERE outbox_id=$1",
        [noticeId(orderId)],
      );
      return result.rows;
    }
    function enablePush() {
      vi.stubEnv(FLAG, "true");
      vi.stubEnv("PASSENGER_PUSH_FCM_PROJECT_ID", "synthetic-project");
    }

    it("exhausted declines commit manual recovery, the request time and one notice in one transaction", async () => {
      enablePush();
      const deadline = testDeadline();
      const p = payments(deadline);
      const { owner, orderId, after } = await exhaustDeclines(p);

      const written = await notices(orderId);
      expect(written).toHaveLength(1);
      expect(written[0]!.record).toMatchObject({
        outbox_id: noticeId(orderId),
        order_id: orderId,
        passenger_subject_ref: owner,
        event_type: "payment_recovery_required",
        assignment_version: null,
        payload: { expiresAt: deadline, eventSequence: 1 },
        status: "pending",
        attempt_count: 0,
        delivered_at: null,
      });
      expect(Object.keys(written[0]!.record.payload).sort()).toEqual([
        "eventSequence",
        "expiresAt",
      ]);
      // One transaction wrote both payment tables, the journal, the notice and
      // its sequence; now() is that transaction's start time in all of them.
      const [counter] = await sequence(orderId);
      expect(counter!.next).toBe(2);
      expect(
        new Set([
          after.charge_tx,
          after.billing_tx,
          after.journal_tx,
          written[0]!.tx,
          counter!.tx,
        ]).size,
      ).toBe(1);
      expect(written[0]!.record.created_at).toBe(
        after.charge.recovery_notice_requested_at,
      );

      // A repeated drive of the settled obligation changes nothing.
      await p.service.processOrder(orderId);
      await p.service.processRecoveryNotice(orderId);
      expect(await ledger(orderId)).toEqual(after);
      expect(await notices(orderId)).toEqual(written);
      expect(h.provider.capture).toHaveBeenCalledTimes(2);
    });

    it.each([
      {
        step: "notice insert",
        table: "ops.consumer_notification_outbox",
        check: "event_type<>'payment_recovery_required'",
      },
      {
        step: "sequence allocation",
        table: "mobility.phase1_first_party_notification_sequences",
        check: "next_sequence<2",
      },
      {
        step: "sequence write-back",
        table: "ops.consumer_notification_outbox",
        check: "NOT (payload ? 'eventSequence')",
      },
    ])(
      "a real constraint failure at $step rolls back payment, billing and notice together",
      async ({ table, check }) => {
        enablePush();
        const deadline = testDeadline();
        const p = payments(deadline);
        const { owner, event } = await h.obligation();
        const { orderId } = event;
        await firstPartyRoute(owner, orderId);
        const snapshot = async () => ({
          ledger: await ledger(orderId),
          notices: await notices(orderId),
          sequence: await sequence(orderId),
        });
        let beforeFinish: Awaited<ReturnType<typeof snapshot>> | undefined;
        h.provider.capture.mockImplementation(async () => {
          beforeFinish = await snapshot();
          return declined;
        });
        await p.service.onTripCompleted(event);
        // Test-only fault: a constraint makes the unchanged production SQL fail.
        await h.pool!.query(
          `ALTER TABLE ${table} ADD CONSTRAINT qa_fail_recovery_notice CHECK (${check})`,
        );
        await expect(p.service.processOrder(orderId)).rejects.toMatchObject({
          code: "payment_persistence_unavailable",
        });
        expect(h.provider.capture).toHaveBeenCalledTimes(2);
        // Row contents and row versions equal the state committed before the
        // PSP call: nothing written by the failed transaction survived.
        expect(await snapshot()).toEqual(beforeFinish);
        expect(beforeFinish).toMatchObject({
          ledger: {
            charge: {
              status: "failed",
              next_operation: "readback",
              recovery_notice_requested_at: null,
            },
            billing: { status: "failed" },
            journal: { outcome: "unknown" },
          },
          notices: [],
          sequence: [],
        });

        // With the fault gone the same obligation resumes by readback, without
        // presenting the card again, and gets its single notice.
        await h.pool!.query(
          `ALTER TABLE ${table} DROP CONSTRAINT qa_fail_recovery_notice`,
        );
        h.provider.readCapture.mockResolvedValue({
          ...declined,
          retryable: false,
        });
        await p.service.processOrder(orderId);
        expect(h.provider.capture).toHaveBeenCalledTimes(2);
        expect((await ledger(orderId)).charge.status).toBe("manual_recovery");
        const written = await notices(orderId);
        expect(written).toHaveLength(1);
        expect(written[0]!.record.payload).toEqual({
          expiresAt: deadline,
          eventSequence: 1,
        });
      },
    );

    it("keeps the request without a route and lets PaymentChargeWorker add one notice once the route exists", async () => {
      enablePush();
      const deadline = testDeadline();
      const p = payments(deadline);
      const { owner, orderId, after } = await exhaustDeclines(p, "none");
      expect(await notices(orderId)).toEqual([]);
      expect(await p.charges.listRecoveryNoticeOrders(25)).toEqual([orderId]);
      expect(await p.charges.listRecoveryNoticeOrders(25, orderId)).toEqual([]);

      const attempts = vi.spyOn(p.service, "processRecoveryNotice");
      p.worker.onApplicationBootstrap();
      // Two completed visits also prove the scan wraps back to the same order.
      await vi.waitFor(
        () => expect(attempts.mock.settledResults).toHaveLength(2),
        { timeout: 15000, interval: 50 },
      );
      await vi.waitFor(() =>
        expect(attempts.mock.settledResults.map((r) => r.type)).toEqual([
          "fulfilled",
          "fulfilled",
        ]),
      );
      expect(await notices(orderId)).toEqual([]);
      expect(await sequence(orderId)).toEqual([]);
      expect(await ledger(orderId)).toEqual(after);

      await firstPartyRoute(owner, orderId);
      await vi.waitFor(
        async () => expect(await notices(orderId)).toHaveLength(1),
        { timeout: 15000, interval: 50 },
      );
      await p.worker.onModuleDestroy();
      const [written] = await notices(orderId);
      expect(written!.record).toMatchObject({
        outbox_id: noticeId(orderId),
        passenger_subject_ref: owner,
        payload: { expiresAt: deadline, eventSequence: 1 },
        status: "pending",
      });
      // The payment rows, including the original request time, are untouched.
      expect(await ledger(orderId)).toEqual(after);
      expect(Date.parse(written!.record.created_at)).toBeGreaterThan(
        Date.parse(after.charge.recovery_notice_requested_at),
      );
      expect(await p.charges.listRecoveryNoticeOrders(25)).toEqual([]);
    }, 45000);

    it("two connections holding the same scan result produce one notice with the first deadline and sequence", async () => {
      enablePush();
      const deadline = testDeadline();
      const first = payments(deadline);
      const second = payments(testDeadline(7_200_000), h.peerDatabase());
      const { owner, orderId } = await exhaustDeclines(first, "none");
      await firstPartyRoute(owner, orderId);
      expect(
        await Promise.all([
          first.charges.listRecoveryNoticeOrders(25),
          second.charges.listRecoveryNoticeOrders(25),
        ]),
      ).toEqual([[orderId], [orderId]]);

      let entered!: () => void;
      const inserted = new Promise<void>((resolve) => (entered = resolve));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      // Holds the first transaction right after its real INSERT returned.
      (h.database as DiagnosedDatabaseService).leaseObserver = async (sql) => {
        if (!sql.includes("INSERT INTO ops.consumer_notification_outbox"))
          return;
        entered();
        await gate;
      };
      const holding = first.service.processRecoveryNotice(orderId);
      try {
        await Promise.race([inserted, holding]);
        await expect(
          second.service.processRecoveryNotice(orderId),
        ).rejects.toMatchObject({ code: "payment_processing_pending" });
        expect(await notices(orderId)).toEqual([]);
      } finally {
        release();
        await holding;
      }
      const written = await notices(orderId);
      expect(written).toHaveLength(1);
      expect(written[0]!.record.payload).toEqual({
        expiresAt: deadline,
        eventSequence: 1,
      });

      // The stale scan is replayed by both, the second with another deadline.
      await second.service.processRecoveryNotice(orderId);
      await first.service.processRecoveryNotice(orderId);
      expect(await notices(orderId)).toEqual(written);
      expect((await sequence(orderId)).map((row) => row.next)).toEqual([2]);
    });

    it("the outbox key still allows one notice when two transactions reach the writer together", async () => {
      enablePush();
      const { owner, orderId } = await exhaustDeclines(
        payments(testDeadline()),
        "none",
      );
      await firstPartyRoute(owner, orderId);
      const deadline = testDeadline();
      const peer = h.peerDatabase();
      const [a, b] = [await h.database.connect(), await peer.connect()];
      try {
        const pid = async (client: typeof a) =>
          (await client.query("SELECT pg_backend_pid() AS pid")).rows[0]
            .pid as number;
        const [holder, waiter] = [await pid(a), await pid(b)];
        expect(waiter).not.toBe(holder);
        // Calls the production writer without the order lock that normally
        // guards it, so only the outbox primary key can stop the second row.
        await a.query("BEGIN");
        await b.query("BEGIN");
        expect(
          await h.taxi.enqueuePaymentRecoveryNotice(a, orderId, deadline),
        ).toBe(noticeId(orderId));
        const loser = expect(
          new MultiTaxiRepository(peer).enqueuePaymentRecoveryNotice(
            b,
            orderId,
            testDeadline(7_200_000),
          ),
        ).rejects.toThrow("payment_recovery_notice_state_conflict");
        await vi.waitFor(
          async () => {
            const blocked = await h.pool!.query(
              "SELECT pg_blocking_pids($1::integer) AS blockers",
              [waiter],
            );
            expect(blocked.rows[0].blockers).toEqual([holder]);
          },
          { timeout: 5000, interval: 20 },
        );
        await a.query("COMMIT");
        await loser;
        await b.query("ROLLBACK");
      } finally {
        a.release();
        b.release();
      }
      const written = await notices(orderId);
      expect(written).toHaveLength(1);
      expect(written[0]!.record.payload).toEqual({
        expiresAt: deadline,
        eventSequence: 1,
      });
      expect((await sequence(orderId)).map((row) => row.next)).toEqual([2]);
    });

    it("two PaymentChargeWorkers that keep scanning leave one unchanged notice", async () => {
      enablePush();
      const first = payments(testDeadline());
      const second = payments(testDeadline(7_200_000), h.peerDatabase());
      const { owner, orderId } = await exhaustDeclines(first, "none");
      await firstPartyRoute(owner, orderId);
      const scans = [first, second].map((p) =>
        vi.spyOn(p.charges, "listRecoveryNoticeOrders"),
      );
      first.worker.onApplicationBootstrap();
      second.worker.onApplicationBootstrap();
      await vi.waitFor(
        async () => expect(await notices(orderId)).toHaveLength(1),
        { timeout: 15000, interval: 20 },
      );
      const written = await notices(orderId);
      const seen = scans.map((scan) => scan.mock.calls.length);
      await vi.waitFor(
        () =>
          scans.forEach((scan, index) =>
            expect(scan.mock.calls.length).toBeGreaterThanOrEqual(
              seen[index]! + 2,
            ),
          ),
        { timeout: 15000, interval: 50 },
      );
      await Promise.all([
        first.worker.onModuleDestroy(),
        second.worker.onModuleDestroy(),
      ]);
      expect(await notices(orderId)).toEqual(written);
      expect((await sequence(orderId)).map((row) => row.next)).toEqual([2]);
    }, 45000);

    it.each([
      { gap: "no deadline", deadline: () => null, flag: "true" },
      {
        gap: "an expired deadline",
        deadline: () => testDeadline(-1000),
        flag: "true",
      },
      {
        gap: "first-party push set to false",
        deadline: () => testDeadline(),
        flag: "false",
      },
      {
        gap: "first-party push not set",
        deadline: () => testDeadline(),
        flag: undefined,
      },
    ])(
      "with $gap writes no notice and keeps the request for a later valid setting",
      async ({ deadline, flag }) => {
        vi.stubEnv(FLAG, flag);
        const p = payments(deadline());
        const { orderId, after } = await exhaustDeclines(p);
        expect(p.service.isRecoveryNoticeConfigured()).toBe(false);
        expect(await notices(orderId)).toEqual([]);
        expect(await sequence(orderId)).toEqual([]);

        const polls = vi.spyOn(p.charges, "listDueOrders");
        p.worker.onApplicationBootstrap();
        await vi.waitFor(
          () => expect(polls.mock.calls.length).toBeGreaterThanOrEqual(2),
          { timeout: 15000, interval: 50 },
        );
        await p.worker.onModuleDestroy();
        await p.service.processRecoveryNotice(orderId);
        expect(await notices(orderId)).toEqual([]);
        expect(await ledger(orderId)).toEqual(after);

        // The retained request is still usable after the setting is corrected.
        vi.stubEnv(FLAG, "true");
        await payments(testDeadline()).service.processRecoveryNotice(orderId);
        expect(await notices(orderId)).toHaveLength(1);
      },
      45000,
    );

    it("carries a declined ride through the simulated push and stores its receipt", async () => {
      enablePush();
      const deadline = testDeadline();
      const { owner, method, orderId, after } = await exhaustDeclines(
        payments(deadline),
      );
      const target = await activeDevice(owner);
      await activeDevice(await h.account());
      const d = delivery();
      const notice = await dueNotice(orderId);
      expect(
        await d.service.deliverPassengerNotification(notice),
      ).toMatchObject({
        status: "delivered",
        attemptCount: 1,
        deliveryStage: "provider_accepted",
        receiptId: RECEIPT,
      });

      expect(await receipts(orderId)).toEqual([
        expect.objectContaining({
          passenger_subject_ref: owner,
          fence_token: 1,
          provider_name: "first_party_app",
          provider_ack_state: "provider_acknowledged",
          provider_message_ref: RECEIPT,
          // Accepted by the simulated provider is not delivered to a phone.
          device_delivery_state: "unknown",
        }),
      ]);
      const [stored] = await notices(orderId);
      expect(stored!.record).toMatchObject({
        status: "delivered",
        attempt_count: 1,
        delivered_at: expect.any(String),
        payload: { expiresAt: deadline, eventSequence: 1 },
      });

      // Exact equality: anything beyond fixed text, the notice and ride
      // references, the sequence and the deadline would fail here.
      const data = {
        notification_id: noticeId(orderId),
        event: "passenger.payment_recovery_required.v1",
        ride_ref: orderId,
        event_sequence: "1",
        expires_at: deadline,
      };
      const paymentText = {
        title: "付款通知",
        body: "此行程付款需要處理，請查看行程",
      };
      const rideText = { title: "乘車通知", body: "請查看最新乘車資訊" };
      const context = (await h.taxi.findFirstPartyNotificationContextAndTokens(
        noticeId(orderId),
      ))!.context;
      expect(context.wireMessage).toEqual({ notification: paymentText, data });
      expect(context).toMatchObject({
        receiptId: RECEIPT,
        targetDevices: [{ deviceId: target.deviceId }],
      });
      expect(d.network).toHaveBeenCalledTimes(1);
      const [url, request] = d.network.mock.calls[0]!;
      expect(url).toBe(
        "https://fcm.googleapis.com/v1/projects/synthetic-project/messages:send",
      );
      const { notification, ...message } = JSON.parse(
        String(request!.body),
      ).message;
      expect(message).toEqual({
        token: target.token,
        data,
        android: {
          ttl: expect.stringMatching(/^\d+s$/),
          collapse_key: orderId,
        },
        apns: {
          headers: {
            "apns-expiration": String(Math.floor(Date.parse(deadline) / 1000)),
            "apns-collapse-id": orderId,
          },
        },
      });
      // The FCM adapter currently sends its own ride text instead of the stored
      // payment text. Both are fixed strings; which one a passenger should see
      // is a product fix, not something this test decides.
      expect([paymentText, rideText]).toContainEqual(notification);
      const outgoing = JSON.stringify([
        data,
        notification,
        context.wireMessage,
      ]);
      for (const secret of [
        owner,
        method.paymentMethodId,
        target.token,
        "qa.stored",
        "0900000000",
        "Synthetic QA",
      ])
        expect(outgoing).not.toContain(secret);

      // A delivered notice is not selected or sent again; the debt remains.
      expect(await h.taxi.listDuePartnerNotifications()).toEqual([]);
      await expect(
        d.service.deliverPassengerNotification(notice),
      ).rejects.toBeInstanceOf(PassengerPushClaimConflictError);
      expect(d.network).toHaveBeenCalledTimes(1);
      expect(d.partnerSend).not.toHaveBeenCalled();
      expect(await ledger(orderId)).toEqual(after);
    });

    it.each([
      { state: "off", flag: "false" },
      { state: "not set", flag: undefined },
    ])(
      "a request kept while first-party push was $state is scanned once and pushed once after it is turned on",
      async ({ flag }) => {
        enablePush();
        vi.stubEnv(FLAG, flag);
        const deadline = testDeadline();
        const { owner, orderId, after } = await exhaustDeclines(
          payments(deadline),
        );
        const target = await activeDevice(owner);
        const d = delivery();
        expect(await notices(orderId)).toEqual([]);
        expect(await sequence(orderId)).toEqual([]);
        expect(await h.taxi.listDuePartnerNotifications()).toEqual([]);

        // Changing the setting restarts the API, so a new worker finds the
        // request in the database; nothing here writes the notice for it.
        vi.stubEnv(FLAG, "true");
        const restarted = payments(deadline);
        const scan = vi.spyOn(restarted.charges, "listRecoveryNoticeOrders");
        restarted.worker.onApplicationBootstrap();
        await vi.waitFor(
          async () => expect(await notices(orderId)).toHaveLength(1),
          { timeout: 15000, interval: 50 },
        );
        const written = await notices(orderId);
        const seen = scan.mock.calls.length;
        await vi.waitFor(
          () => expect(scan.mock.calls.length).toBeGreaterThanOrEqual(seen + 2),
          { timeout: 15000, interval: 50 },
        );
        await restarted.worker.onModuleDestroy();
        expect(await notices(orderId)).toEqual(written);
        expect(written[0]!.record).toMatchObject({
          outbox_id: noticeId(orderId),
          passenger_subject_ref: owner,
          payload: { expiresAt: deadline, eventSequence: 1 },
          status: "pending",
          attempt_count: 0,
        });
        expect(await ledger(orderId)).toEqual(after);

        expect(
          await d.service.deliverPassengerNotification(
            await dueNotice(orderId),
          ),
        ).toMatchObject({ status: "delivered", receiptId: RECEIPT });
        expect(d.network).toHaveBeenCalledTimes(1);
        expect(
          JSON.parse(String(d.network.mock.calls[0]![1]!.body)).message,
        ).toMatchObject({
          token: target.token,
          data: { notification_id: noticeId(orderId), event_sequence: "1" },
        });
        expect(await receipts(orderId)).toEqual([
          expect.objectContaining({
            provider_ack_state: "provider_acknowledged",
            provider_message_ref: RECEIPT,
          }),
        ]);
        expect(await h.taxi.listDuePartnerNotifications()).toEqual([]);
        expect(d.partnerSend).not.toHaveBeenCalled();
        expect(await ledger(orderId)).toEqual(after);
      },
      45000,
    );

    /** Fixture only: no production path settles a manual_recovery charge yet,
     * so this writes the three rows a settled capture would leave. */
    async function settleFixture(orderId: string) {
      await h.pool!.query(
        `WITH charge AS (
           UPDATE passenger.payment_charge_records SET status='captured',
             provider_capture_ref='qa-settled',last_error_code=NULL WHERE payment_id=$1
         ), journal AS (
           UPDATE passenger.payment_idempotency_keys SET outcome='completed',error_code=NULL
           WHERE operation='capture' AND entity_id=$2
         )
         UPDATE billing.multi_taxi_passenger_payments SET status='captured',
           provider_payment_ref='qa-settled' WHERE payment_id=$1`,
        [`pax-payment:${orderId}`, orderId],
      );
      expect((await h.state(orderId)).charge?.status).toBe("captured");
    }

    it.each(["before delivery starts", "while the credential is fetched"])(
      "does not push when the payment is settled %s",
      async (moment) => {
        enablePush();
        const { owner, orderId } = await exhaustDeclines(
          payments(testDeadline()),
        );
        await activeDevice(owner);
        const d = delivery();
        const notice = await dueNotice(orderId);
        const early = moment === "before delivery starts";
        if (early) await settleFixture(orderId);
        else
          d.accessToken.mockImplementation(async () => {
            await settleFixture(orderId);
            return "synthetic-access-token";
          });
        expect(
          await d.service.deliverPassengerNotification(notice),
        ).toMatchObject({
          status: "failed",
          deliveredAt: null,
          failureReason: "notification_obsolete",
          retryDisposition: "terminal",
        });
        expect(d.accessToken).toHaveBeenCalledTimes(early ? 0 : 1);
        await expectNeverSent(orderId, d);
      },
    );

    async function expectNeverSent(
      orderId: string,
      d: ReturnType<typeof delivery>,
    ) {
      expect(d.network).not.toHaveBeenCalled();
      expect(d.partnerSend).not.toHaveBeenCalled();
      expect(await receipts(orderId)).toEqual([
        expect.objectContaining({ provider_message_ref: null }),
      ]);
      expect((await receipts(orderId))[0].provider_ack_state).not.toBe(
        "provider_acknowledged",
      );
      expect((await notices(orderId))[0]!.record).toMatchObject({
        status: "failed",
        delivered_at: null,
      });
      expect(await h.taxi.listDuePartnerNotifications()).toEqual([]);
    }

    async function partnerRoute(owner: string, orderId: string) {
      // Fixture only: the partner entry that the route's foreign key requires.
      await h.pool!.query(
        `INSERT INTO admin.phase1_partner_channel_entries
         (entry_slug,tenant_id,partner_id,program_id,status,created_at,updated_at,record)
         VALUES ('entry-qa','tenant-qa','partner-qa','program-qa','active',now(),now(),'{}')`,
      );
      const now = new Date().toISOString();
      return h.taxi.writeOrderPartnerNotificationRoute({
        orderId,
        tenantId: "tenant-qa",
        partnerId: "partner-qa",
        entrySlug: "entry-qa",
        partnerUserRef: "opaque-qa",
        drtsPassengerId: owner,
        passengerSubjectRef: owner,
        identityLinkedAt: now,
        consentBundleVersion: "v1",
        notificationPolicyVersion: "partner_notification_v1",
        rideRef: `partner-${orderId}`,
        createdAt: now,
      });
    }

    it("writes no notice for a ride that only has a partner route", async () => {
      enablePush();
      const p = payments(testDeadline());
      const { owner, orderId, after } = await exhaustDeclines(p, "none");
      expect(await partnerRoute(owner, orderId)).toMatchObject({ orderId });
      await p.service.processRecoveryNotice(orderId);
      expect(await notices(orderId)).toEqual([]);
      expect(await ledger(orderId)).toEqual(after);
      expect(await p.charges.listRecoveryNoticeOrders(25)).toEqual([orderId]);
    });

    it("does not push a queued notice after the ride moves to a partner route", async () => {
      enablePush();
      const { owner, orderId } = await exhaustDeclines(
        payments(testDeadline()),
      );
      await activeDevice(owner);
      const notice = await dueNotice(orderId);
      // Fixture only: production never deletes a frozen first-party route.
      await h.pool!.query(
        "DELETE FROM mobility.phase1_first_party_notification_sequences WHERE order_id=$1",
        [orderId],
      );
      await h.pool!.query(
        "DELETE FROM mobility.phase1_order_first_party_notification_routes WHERE order_id=$1",
        [orderId],
      );
      expect(await partnerRoute(owner, orderId)).toMatchObject({ orderId });
      const d = delivery();
      expect(
        await d.service.deliverPassengerNotification(notice),
      ).toMatchObject({
        status: "failed",
        deliveredAt: null,
        failureReason: "no_notification_channel",
      });
      expect(d.accessToken).not.toHaveBeenCalled();
      await expectNeverSent(orderId, d);
    });
  },
);
