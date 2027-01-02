import { Inject, Injectable, HttpStatus, Optional } from "@nestjs/common";
import {
  PassengerBookingRepository,
  PassengerBookingReplay,
} from "./passenger-booking.repository";
import { computePayloadHash } from "../../../common/idempotency/canonical-json";
import { MultiTaxiService } from "../../multi-taxi/multi-taxi.service";
import { PassengerFareRepository } from "../fare/passenger-fare.repository";
import { PassengerAccountRepository } from "../account/passenger-account.repository";
import { ApiRequestError } from "../../../common/api-envelope";
import type {
  CreateMultiTaxiRideCommand,
  RatePassengerRideCommand,
} from "@drts/contracts";
import { ComplaintService } from "../../complaint/complaint.service";
import { PassengerPushDevicesService } from "../../passenger-push-devices/passenger-push-devices.service";
import { bookingPaymentMethodId } from "../payment/booking-payment.guard";
import {
  activePaymentProviderName,
  PAYMENT_RUNTIME,
} from "../payment/payment-method.service";
import type { PaymentRuntime } from "../payment/payment-runtime.config";
import {
  CreatePassengerRideCommand,
  PassengerBookingSettingsResponse,
  PassengerRideListResponse,
} from "@drts/contracts";

@Injectable()
export class PassengerBookingService {
  constructor(
    private readonly repository: PassengerBookingRepository,
    private readonly multiTaxiService: MultiTaxiService,
    private readonly fareRepository: PassengerFareRepository,
    private readonly accountRepository: PassengerAccountRepository,
    @Optional()
    @Inject(ComplaintService)
    private readonly complaintService: ComplaintService | undefined,
    @Inject(PassengerPushDevicesService)
    private readonly pushDevices: PassengerPushDevicesService,
    @Optional()
    @Inject(PAYMENT_RUNTIME)
    private readonly paymentRuntime?: PaymentRuntime,
  ) {}

  getBookingSettings(): PassengerBookingSettingsResponse {
    return {
      minLeadTimeMinutes: this.multiTaxiService.getMinLeadTimeMinutes(),
      requireSmsVerification: process.env.REQUIRE_SMS_VERIFICATION === "true",
    };
  }

  async createRide(
    passengerId: string,
    req: CreatePassengerRideCommand,
    requestId?: string,
  ) {
    const account = await this.accountRepository.transaction((tx) =>
      tx.lockAccount(passengerId),
    );
    if (!account) {
      throw new ApiRequestError(
        HttpStatus.UNAUTHORIZED,
        "PASSENGER_ACCOUNT_NOT_FOUND",
        "Passenger account not found.",
      );
    }

    const receipt = requestId?.trim()
      ? { key: requestId.trim(), payloadHash: computePayloadHash(req) }
      : undefined;
    if (receipt) {
      const originalOrderId = await this.repository.findCompletedBooking(
        passengerId,
        receipt,
      );
      if (originalOrderId) {
        await this.assertRideOwner(passengerId, originalOrderId);
        return {
          ride: await this.multiTaxiService.getPassengerRideById(
            originalOrderId,
            passengerId,
          ),
        };
      }
    }

    const requireSms = process.env.REQUIRE_SMS_VERIFICATION === "true";
    let phone = "";
    if (requireSms) {
      if (!account.contactPhoneVerified || !account.contactPhone) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "PASSENGER_PHONE_REQUIRED",
          "Verified contact phone is required",
        );
      }
      phone = account.contactPhone;
    } else {
      phone = account.contactPhone || account.verifiedPhone || "";
      if (!phone) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "PASSENGER_PHONE_REQUIRED",
          "Phone number is required",
        );
      }
    }

    const snapshot = await this.fareRepository.findOwnedSnapshot(
      req.fareSnapshotId,
      passengerId,
    );
    if (!snapshot) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "FARE_QUOTE_NOT_FOUND",
        "Quote not found or does not belong to the passenger.",
      );
    }

    const expiresAt = Date.parse(snapshot.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "FARE_QUOTE_EXPIRED",
        "The fare quote has expired.",
      );
    }

    if (
      typeof req.passengerConfirmedAt !== "string" ||
      !req.passengerConfirmedAt
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "PASSENGER_NOT_CONFIRMED",
        "E-19b confirmation time is required.",
      );
    }

    const now = Date.now();
    const confirmedTime = new Date(req.passengerConfirmedAt).getTime();
    if (isNaN(confirmedTime) || confirmedTime > now) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "PASSENGER_NOT_CONFIRMED",
        "E-19b confirmation time is required and cannot be in the future.",
      );
    }

    if (!snapshot.scheduledAt) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "FARE_QUOTE_NOT_SCHEDULED",
        "Only scheduled rides are supported.",
      );
    }

    if (
      !req.scheduledAt ||
      new Date(req.scheduledAt).getTime() !==
        new Date(snapshot.scheduledAt).getTime() ||
      req.origin.lat !== snapshot.origin.lat ||
      req.origin.lng !== snapshot.origin.lng ||
      req.destination.lat !== snapshot.destination.lat ||
      req.destination.lng !== snapshot.destination.lng
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "FARE_QUOTE_MISMATCH",
        "The requested route or schedule does not match the quote.",
      );
    }

    const paymentMethodId = bookingPaymentMethodId(req.paymentMethodId);
    const command: CreateMultiTaxiRideCommand = {
      pickup: {
        lat: req.origin.lat,
        lng: req.origin.lng,
        address: req.origin.address || "Origin",
      },
      dropoff: {
        lat: req.destination.lat,
        lng: req.destination.lng,
        address: req.destination.address || "Destination",
      },
      passenger: {
        passengerId,
        name: account.displayName || "Passenger",
        phone,
      },
      requestedPickupAt: snapshot.scheduledAt,
      timingMode: "scheduled",
      paymentMethodTokenRef: paymentMethodId,
    };

    const result = await this.multiTaxiService
      .createTrustedPassengerRide(
        command,
        passengerId,
        requestId,
        async (orderId, persistRide) => {
          if (!this.pushDevices)
            throw new ApiRequestError(
              503,
              "unavailable",
              "Push route storage is unavailable.",
            );
          // Resolve before commitBooking leases its transaction client: the
          // existing resolver uses the same pool and must not borrow a nested
          // connection. Its ordering still selects the latest eligible device;
          // no device means Web bookings skip the optional notification route.
          const [device] =
            await this.pushDevices.resolveActiveDevices(passengerId);
          const activeProvider =
            this.paymentRuntime !== undefined
              ? activePaymentProviderName(this.paymentRuntime)
              : undefined;
          await this.repository.commitBooking(
            passengerId,
            orderId,
            req.fareSnapshotId,
            new Date(req.passengerConfirmedAt).toISOString(),
            paymentMethodId,
            async (client) => {
              await persistRide(client);
              if (!device) return;
              const route = await this.pushDevices.writeFirstPartyRoute(
                {
                  orderId,
                  tenantId: null,
                  drtsPassengerId: passengerId,
                  passengerSubjectRef: passengerId,
                  appId: device.appId,
                  consentVersion: device.notificationConsentVersion,
                  rideRef: orderId,
                },
                client,
              );
              if (
                route.outcome === "rejected_partner_route_exists" ||
                route.outcome === "rejected_content_mismatch"
              )
                throw new ApiRequestError(
                  409,
                  "FIRST_PARTY_NOTIFICATION_ROUTE_CONFLICT",
                  "Booking notification route could not be stored.",
                  { outcome: route.outcome },
                );
            },
            receipt,
            ...(activeProvider !== undefined ? [activeProvider] : []),
          );
        },
        snapshot.serviceSelection,
      )
      .catch(async (reason: unknown) => {
        if (!(reason instanceof PassengerBookingReplay)) throw reason;
        await this.assertRideOwner(passengerId, reason.orderId);
        return { ride: { orderId: reason.orderId } };
      });

    const view = await this.multiTaxiService.getPassengerRideById(
      result.ride.orderId,
      passengerId,
    );
    return { ride: view };
  }

  async getRideList(
    passengerId: string,
    limit: number,
    cursor?: string,
    status?: "active" | "completed" | "cancelled",
  ): Promise<PassengerRideListResponse> {
    let currentCursorCreatedAt = undefined;
    let currentCursorOrderId = undefined;

    if (cursor) {
      try {
        const decoded = JSON.parse(
          Buffer.from(cursor, "base64").toString("utf-8"),
        );
        if (!decoded || typeof decoded !== "object") {
          throw new Error("Missing fields");
        }
        if (
          typeof decoded.createdAt !== "string" ||
          typeof decoded.orderId !== "string"
        ) {
          throw new Error("Invalid types");
        }
        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            decoded.orderId,
          )
        ) {
          throw new Error("Invalid UUID");
        }
        if (isNaN(new Date(decoded.createdAt).getTime())) {
          throw new Error("Invalid date");
        }
        currentCursorCreatedAt = decoded.createdAt;
        currentCursorOrderId = decoded.orderId;
      } catch {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "INVALID_CURSOR",
          "Invalid cursor",
        );
      }
    }

    const maxItems = limit;
    const rides = [];
    let nextCursor = undefined;
    let hasMore = true;

    while (rides.length < maxItems && hasMore) {
      const fetchLimit = status
        ? Math.max(maxItems - rides.length, 50)
        : maxItems - rides.length;
      const historyBatch = await this.repository.listBookingHistories(
        passengerId,
        fetchLimit,
        currentCursorCreatedAt,
        currentCursorOrderId,
      );

      if (historyBatch.length === 0) {
        hasMore = false;
        break;
      }

      for (const history of historyBatch) {
        currentCursorCreatedAt = history.createdAt;
        currentCursorOrderId = history.orderId;

        try {
          const view = await this.multiTaxiService.getPassengerRideById(
            history.orderId,
            passengerId,
          );

          let matches = true;
          if (status === "active") {
            matches = !["completed", "cancelled", "exception_hold"].includes(
              view.order.status,
            );
          } else if (status === "completed" || status === "cancelled") {
            matches = view.order.status === status;
          }

          if (matches) {
            rides.push(view);
          }
        } catch (error) {
          if (!(error instanceof ApiRequestError) || error.getStatus() !== 404)
            throw error;
        }

        if (rides.length >= maxItems) {
          nextCursor = Buffer.from(
            JSON.stringify({
              createdAt: currentCursorCreatedAt,
              orderId: currentCursorOrderId,
            }),
          ).toString("base64");
          break;
        }
      }

      if (historyBatch.length < fetchLimit) {
        hasMore = false;
      }
    }

    return { rides, ...(nextCursor ? { nextCursor } : {}) };
  }

  async getActiveRides(passengerId: string) {
    const rides = [];
    let currentCursorCreatedAt = undefined;
    let currentCursorOrderId = undefined;
    let hasMore = true;

    while (hasMore) {
      const historyBatch = await this.repository.listBookingHistories(
        passengerId,
        50,
        currentCursorCreatedAt,
        currentCursorOrderId,
      );

      if (historyBatch.length === 0) {
        hasMore = false;
        break;
      }

      for (const history of historyBatch) {
        currentCursorCreatedAt = history.createdAt;
        currentCursorOrderId = history.orderId;

        try {
          const view = await this.multiTaxiService.getPassengerRideById(
            history.orderId,
            passengerId,
          );
          if (
            !["completed", "cancelled", "exception_hold"].includes(
              view.order.status,
            )
          ) {
            rides.push(view);
          }
        } catch (error) {
          if (!(error instanceof ApiRequestError) || error.getStatus() !== 404)
            throw error;
        }
      }

      if (historyBatch.length < 50) {
        hasMore = false;
      }
    }
    return { rides };
  }

  async rateRide(
    passengerId: string,
    orderId: string,
    body: RatePassengerRideCommand,
  ) {
    await this.getRide(passengerId, orderId);
    const score = body?.rating;
    if (
      score !== 1 &&
      score !== 2 &&
      score !== 3 &&
      score !== 4 &&
      score !== 5
    ) {
      throw new ApiRequestError(
        400,
        "PASSENGER_RATING_SCORE_INVALID",
        "Rating must be between 1 and 5.",
      );
    }
    if (
      body.contactRequested !== undefined &&
      typeof body.contactRequested !== "boolean"
    ) {
      throw new ApiRequestError(
        400,
        "PASSENGER_RATING_CONSENT_INVALID",
        "Contact requested must be a boolean.",
      );
    }
    if (
      body.comments !== undefined &&
      (typeof body.comments !== "string" ||
        Array.from(body.comments).length > 200)
    ) {
      throw new ApiRequestError(
        400,
        "PASSENGER_RATING_COMMENT_INVALID",
        "Comments must be at most 200 characters.",
      );
    }
    if (!this.complaintService)
      throw new ApiRequestError(
        503,
        "PASSENGER_COMPLAINT_STORAGE_UNAVAILABLE",
        "Rating consent storage is unavailable.",
      );
    const command = {
      score,
      tags: body.tags ?? [],
      comment: body.comments?.trim() || null,
    };
    const hook = this.complaintService.preparePassengerRatingHook(
      passengerId,
      orderId,
      body.contactRequested === true,
      command,
    );
    await this.multiTaxiService.submitTrustedPassengerRating(
      orderId,
      command,
      passengerId,
      hook,
    );
    await hook.afterCommit();
    return { success: true };
  }

  async getRide(passengerId: string, orderId: string) {
    await this.assertRideOwner(passengerId, orderId);
    return this.multiTaxiService.getPassengerRideById(orderId, passengerId);
  }

  async assertRideOwner(passengerId: string, orderId: string) {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        orderId,
      )
    ) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "PASSENGER_RIDE_NOT_FOUND",
        "Ride not found",
      );
    }
    const ownerId = await this.repository.getBookingHistoryOwner(orderId);
    if (ownerId !== passengerId) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "PASSENGER_RIDE_NOT_FOUND",
        "Ride not found",
      );
    }
  }
}
