import { Injectable } from "@nestjs/common";
import type {
  FirstPartyPushProvider,
  FirstPartyPushDeviceTarget,
  FirstPartyPushProviderResult,
  FirstPartyPushLateValidation,
} from "./first-party-notification.transport";
import type { FirstPartyPushMessage } from "@drts/contracts";
import type { GoogleCloudTokens } from "../../common/google-cloud/google-cloud-object-client";
import { GoogleMetadataTokens } from "../../common/google-cloud/google-cloud-object-client";
import {
  DEFAULT_FCM_V1_DEADLINE_MS,
  isValidFcmProjectId,
  sendFcmV1Message,
} from "../../common/google-cloud/fcm-v1-transport";

@Injectable()
export class FcmFirstPartyPushProvider implements FirstPartyPushProvider {
  // MultiTaxiModule constructs this via a factory: interfaces are not Nest tokens.
  constructor(
    private readonly tokens: GoogleCloudTokens = new GoogleMetadataTokens(),
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  isConfigured(): boolean {
    return (
      process.env.PASSENGER_PUSH_FIRST_PARTY_ENABLED === "true" &&
      isValidFcmProjectId(process.env.PASSENGER_PUSH_FCM_PROJECT_ID)
    );
  }

  async send(
    message: FirstPartyPushMessage,
    target: FirstPartyPushDeviceTarget,
    validateBeforeSend: FirstPartyPushLateValidation,
  ): Promise<FirstPartyPushProviderResult> {
    if (!this.isConfigured()) return { kind: "configuration_blocked" };
    if (typeof validateBeforeSend !== "function")
      return { kind: "configuration_blocked" };
    const projectId = process.env.PASSENGER_PUSH_FCM_PROJECT_ID!;
    const notification = message.notification;
    const data = message.data;
    return sendFcmV1Message({
      projectId,
      deviceToken: target.token,
      expiresAtMs: Date.parse(data.expires_at),
      validateBeforeSend,
      tokens: this.tokens,
      fetchImpl: this.fetchImpl,
      deadlineMs: DEFAULT_FCM_V1_DEADLINE_MS,
      buildPayload: ({ ttlSeconds, expiresAtEpochSeconds }) => ({
        message: {
          token: target.token,
          notification: {
            title: notification.title,
            body: notification.body,
          },
          data: {
            notification_id: data.notification_id,
            event: data.event,
            ride_ref: data.ride_ref,
            event_sequence: data.event_sequence,
            expires_at: data.expires_at,
          },
          android: { ttl: `${ttlSeconds}s`, collapse_key: data.ride_ref },
          apns: {
            headers: {
              "apns-expiration": String(expiresAtEpochSeconds),
              "apns-collapse-id": data.ride_ref,
            },
          },
        },
      }),
    });
  }
}
