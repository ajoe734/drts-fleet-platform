import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "../../apps/api/src/common/api-envelope";
import { JwtAuthService } from "../../apps/api/src/common/auth/jwt-auth.service";
import { DatabaseService } from "../../apps/api/src/common/db/database.service";
import { DriverDeviceSessionRepository } from "../../apps/api/src/modules/auth/driver-device-session.repository";
import { DriverDeviceSessionService } from "../../apps/api/src/modules/auth/driver-device-session.service";
import { DriverOnboardingDeliveryService } from "../../apps/api/src/modules/driver-onboarding/driver-onboarding-delivery.service";
import { DriverOnboardingOutboxRepository } from "../../apps/api/src/modules/driver-onboarding/driver-onboarding-outbox.repository";
import { createDriverOnboardingTransport } from "../../apps/api/src/modules/driver-onboarding/driver-onboarding-transport";
import { SupplyReviewService } from "../../apps/api/src/modules/fleet-partner/supply-review.service";
import { IdentityRepository } from "../../apps/api/src/modules/identity/identity.repository";
import {
  routeDriverActivationLink,
  takeDriverActivationToken,
} from "../../apps/driver-app/lib/driver-activation-link";
import {
  approvalRecords,
  services,
} from "../unit/normal-onboarding-supply-pair-20261020/fixture";

// All resources belong to this one hosted runner. Never select a shared DB,
// an external mail relay or SMS credentials from the surrounding environment.
const hosted = process.env.DRTS_DRIVER_EMAIL_ACCEPTANCE === "true";
const ciDatabase =
  "postgresql://postgres:postgres@127.0.0.1:5432/driver_email_ci";
const mailbox = "http://127.0.0.1:8025/api/v1";

type Message = { ID: string; To: { Address: string }[] };
async function receive(recipient: string): Promise<string> {
  const options = {
    redirect: "error" as const,
    signal: AbortSignal.timeout(10_000),
  };
  let id: string | undefined;
  await vi.waitFor(
    async () => {
      const list = await fetch(`${mailbox}/messages`, options);
      if (!list.ok) throw new Error("Unable to read the CI mailbox");
      const { messages } = (await list.json()) as { messages: Message[] };
      id = messages.find((message) =>
        message.To.some(({ Address }) => Address === recipient),
      )?.ID;
      if (!id) throw new Error("Approval email has not arrived");
    },
    { timeout: 8_000 },
  );
  const received = await fetch(
    `${mailbox}/message/${encodeURIComponent(id!)}`,
    options,
  );
  if (!received.ok) throw new Error("Unable to read the received email");
  return ((await received.json()) as { Text: string }).Text;
}

describe.skipIf(!hosted)(
  "driver onboarding via the actual CI SMTP inbox (no SMS provider)",
  () => {
    afterEach(() => vi.unstubAllEnvs());

    it.each([
      {
        first: "link",
        environment: "test",
        expectedSms: { status: "failed", reasonCode: "transport_unavailable" },
      },
      {
        first: "manual",
        environment: "development",
        expectedSms: { status: "skipped", reasonCode: "synthetic_recipient" },
      },
    ] as const)(
      "binds via the received $first proof in $environment and refuses reuse of the alternate proof",
      async ({ first, environment, expectedSms }) => {
        if (
          process.env.GITHUB_ACTIONS !== "true" ||
          process.env.DATABASE_URL !== ciDatabase
        ) {
          throw new Error(
            "Driver email acceptance requires its isolated GitHub runner database",
          );
        }
        for (const key of [
          "DRIVER_ONBOARDING_CODE_PEPPER",
          "DRIVER_ONBOARDING_DELIVERY_KEY",
          "JWT_SECRET",
        ]) {
          vi.stubEnv(key, randomBytes(32).toString("hex"));
        }
        vi.stubEnv("DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED", "true");
        const db = new DatabaseService();
        try {
          const { registry, profile, submissions } = services(db);
          const sessions = new DriverDeviceSessionService(
            new JwtAuthService(new IdentityRepository(), undefined, registry),
            profile,
            new DriverDeviceSessionRepository(db),
            registry,
          );
          const delivery = new DriverOnboardingDeliveryService(
            new DriverOnboardingOutboxRepository(db),
            sessions,
            createDriverOnboardingTransport({
              DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED: "true",
              DRTS_ENV: environment,
              MAILPIT_SMTP_PORT: "1025",
            }),
          );
          const review = new SupplyReviewService(
            registry,
            submissions,
            delivery,
          );
          const { driver } = approvalRecords(registry);
          const email = `driver-${randomUUID()}@example.invalid`;
          const mobile = first === "link" ? "0900000001" : "0900000002";
          await submissions.persistChanges({
            submissions: [
              {
                ...driver,
                canonicalDriverId: null,
                status: "in_review",
                revisionNo: 2,
              },
            ],
            driverDrafts: [
              {
                submissionId: driver.submissionId,
                name: "CI driver",
                mobile,
                email,
                professionalDriverLicenseNo: `DL-${first}`,
                professionalDriverLicenseExpiry: "2097-01-01",
                taxiDriverRegistrationNo: `TR-${first}`,
                taxiDriverRegistrationArea: "TPE",
                taxiDriverRegistrationExpiry: "2097-01-01",
                supportedServiceProductCodes: ["taxi_realtime"],
                preferredVehicleSubmissionId: null,
              },
            ],
          });
          const approved = await review.approveSubmission(
            driver.submissionId,
            { expectedRevisionNo: 2, reasonCode: "all_documents_valid" },
            "ci-reviewer",
          );
          expect(approved.status).toBe("approved");
          expect(approved.canonicalDriverId).toBeTruthy();
          await delivery.drain();
          expect(await delivery.getSummary(driver.submissionId)).toMatchObject([
            { channel: "email", status: "accepted" },
            { channel: "sms", ...expectedSms },
          ]);
          // The received message is the only source of both proofs. Never print
          // its body, activation URL, manual code, or returned session tokens.
          const body = await receive(email);
          const link = body
            .match(
              /^https:\/\/api\.smarttransport\.tw\/driver-activate#token=[A-Za-z0-9_-]+\s*$/m,
            )?.[0]
            .trim();
          const code = body.match(/驗證碼 (\d{6})(?!\d)/)?.[1];
          if (
            !link ||
            !code ||
            routeDriverActivationLink(link) !== "/driver-activate"
          )
            throw new Error("Missing activation proofs in the received email");
          const token = takeDriverActivationToken();
          if (!token)
            throw new Error("Driver App did not recognize the received link");
          const manual = {
            registrationCode: code,
            registrationContact: mobile,
          };
          const activation = { activationToken: token };
          const session = await sessions.register({
            deviceId: randomUUID(),
            ...(first === "link" ? activation : manual),
          });
          expect(session.driverId).toBe(approved.canonicalDriverId);
          expect(
            await sessions.isBindingActive(
              session.bindingId,
              session.deviceId,
              session.driverId,
            ),
          ).toBe(true);
          const replay = await sessions
            .register({
              deviceId: randomUUID(),
              ...(first === "link" ? manual : activation),
            })
            .then(
              () => "unexpected_binding",
              (error: unknown) =>
                error instanceof ApiRequestError
                  ? error.code
                  : "unexpected_error",
            );
          expect(replay).toBe("DRIVER_REGISTRATION_INVALID");
        } finally {
          await db.onModuleDestroy();
        }
      },
    );
  },
);
