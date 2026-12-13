import { HttpStatus, StreamableFile, type ArgumentsHost } from "@nestjs/common";
import { HEADERS_METADATA } from "@nestjs/common/constants";
import { lastValueFrom, of } from "rxjs";
import { describe, expect, it, vi } from "vitest";

import {
  ApiRequestError,
  toApiSuccessEnvelope,
} from "../../src/common/api-envelope";
import { SnakeCaseExceptionFilter } from "../../src/common/snake-case.exception-filter";
import { SnakeCaseInterceptor } from "../../src/common/snake-case.interceptor";
import { DriverActivationLinksController } from "../../src/modules/auth/driver-activation-links.controller";

describe("snake_case runtime serialization", () => {
  it("serializes success envelopes through the global interceptor path", async () => {
    const interceptor = new SnakeCaseInterceptor();

    const result = await lastValueFrom(
      interceptor.intercept({} as never, {
        handle: () =>
          of(toApiSuccessEnvelope({ orderId: "ORD-001" }, "req-wire-rt-001")),
      }),
    );

    expect(result).toEqual({
      data: {
        order_id: "ORD-001",
      },
      meta: {
        request_id: "req-wire-rt-001",
        timestamp: expect.any(String),
      },
    });
  });

  it("preserves StreamableFile responses instead of serializing their stream", async () => {
    const interceptor = new SnakeCaseInterceptor();
    const file = new StreamableFile(Buffer.from("statement,csv\n"), {
      type: "text/csv",
    });

    const result = await lastValueFrom(
      interceptor.intercept({} as never, {
        handle: () => of(file),
      }),
    );

    expect(result).toBe(file);
  });

  it("preserves Apple's case-sensitive association keys on the wire", async () => {
    const appId = "ABCDEFGHIJ.com.cctechsupport.drts.driver";
    vi.stubEnv("DRIVER_ONBOARDING_IOS_APP_ID", appId);
    try {
      const controller = new DriverActivationLinksController();
      const result = await lastValueFrom(
        new SnakeCaseInterceptor().intercept({} as never, {
          handle: () => of(controller.appleAssociation()),
        }),
      );
      const payload = typeof result === "string" ? JSON.parse(result) : result;
      expect(payload).toEqual({
        applinks: {
          details: [
            { appIDs: [appId], components: [{ "/": "/driver-activate" }] },
          ],
        },
      });
      expect(
        Reflect.getMetadata(HEADERS_METADATA, controller.appleAssociation),
      ).toContainEqual({ name: "Content-Type", value: "application/json" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("serializes ApiRequestError responses through the global exception filter path", () => {
    const filter = new SnakeCaseExceptionFilter();
    const response = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };
    const host = {
      switchToHttp: () => ({
        getResponse: () => response,
      }),
    } as ArgumentsHost;

    filter.catch(
      new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "ORDER_NOT_MODIFIABLE",
        "The order can no longer be modified.",
        { orderId: "ORD-001" },
      ),
      host,
    );

    expect(response.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(response.json).toHaveBeenCalledWith({
      error: {
        code: "ORDER_NOT_MODIFIABLE",
        message: "The order can no longer be modified.",
        details: {
          order_id: "ORD-001",
        },
        retryable: false,
        trace_id: expect.any(String),
      },
    });
  });
});
