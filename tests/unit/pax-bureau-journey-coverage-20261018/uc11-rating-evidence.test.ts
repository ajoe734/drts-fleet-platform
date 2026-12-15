import { EventEmitter } from "node:events";
import type { Page } from "@playwright/test";
import { describe, expect, it, vi } from "vitest";
import {
  observeRatingPost,
  ratingReadback,
  verifyRatingEvidence,
} from "../../e2e/pax-bureau-acceptance/uc11-rating-evidence";

const orderId = "d9c8050d-bfac-49c5-b718-3bf3c066d312";
const other = "0b6f3c2e-6a51-4d0e-9b55-4a8f2f3c9d10";
const origin = "https://passenger.example";
const path = `/api/passenger-app/rides/${orderId}/ratings`;

// Only the Playwright event boundary is simulated. No header or body accessors.
function observe() {
  const page = Object.assign(new EventEmitter(), {
    url: () => `${origin}/rides/${orderId}`,
  });
  const observer = observeRatingPost(page as unknown as Page, orderId);
  function send(url = origin + path, method = "POST") {
    const request = { method: () => method, url: () => url };
    page.emit("request", request);
    return (status: number) =>
      page.emit("response", { request: () => request, status: () => status });
  }
  return { page, send, ...observer };
}

describe("UC11 rating transport", () => {
  it("pairs the exact request with its own result and detaches", () => {
    const { page, send, stop } = observe();
    const earlier = send(origin + path.replace(orderId, other));
    const rating = send();
    send("https://another.example" + path)(201);
    send(origin + path, "GET")(201);
    send(origin + path + "?unrelated", "GET")(201);
    rating(409);
    earlier(201);
    expect(stop()).toEqual({
      method: "POST",
      path,
      count: 1,
      status: 409,
      otherRidePost: true,
    });
    expect(page.eventNames()).toEqual([]);
  });

  it("does not count a response from before the observation or a different request", () => {
    const { send, stop, page } = observe();
    page.emit("response", { request: () => ({}), status: () => 201 });
    send();
    send(origin + path.replace(orderId, other))(201);
    expect(stop()).toMatchObject({ count: 1, status: null });
  });

  it("does not borrow a 201 or replace a failed response on a repeat", () => {
    const { send, stop } = observe();
    const rating = send();
    send(origin + path + "?retry=1")(201);
    send()(201);
    rating(409);
    expect(stop()).toEqual({
      method: "POST",
      path,
      count: 3,
      status: 409,
      otherRidePost: false,
    });
  });
});

describe("UC11 rating readback under one deadline", () => {
  it.each(["score first", "201 first", "marker first", "no marker"])(
    "keeps the first score while waiting for the response and marker (%s)",
    async (order) => {
      const { send, stop, awaitingResponse } = observe();
      const reply = send();
      const score = vi.fn(async () => 1);
      let marker = order === "marker first";
      if (order === "201 first" || order === "no marker") reply(201);
      const ready = ratingReadback(score, awaitingResponse, async () => marker);
      expect(await ready()).toBe(false);
      if (order === "score first" || order === "marker first") reply(201);
      if (order === "score first") expect(await ready()).toBe(false);
      if (order !== "no marker") marker = true;
      expect(await ready()).toBe(order !== "no marker");
      expect(score).toHaveBeenCalledTimes(1);
      expect(stop()).toMatchObject({ count: 1, status: 201 });
    },
  );

  it("requires an authoritative one even when both other events arrived", async () => {
    const { send, stop, awaitingResponse } = observe();
    send()(201);
    const score = vi.fn(async () => 1).mockResolvedValueOnce(2);
    const ready = ratingReadback(score, awaitingResponse, async () => true);
    expect(await ready()).toBe(false);
    expect(await ready()).toBe(true);
    expect(score).toHaveBeenCalledTimes(2);
    stop();
  });
});

// Stand-ins for the two attachment buffers and the API / PG projections.
// These tests exercise evidence rejection, not image contents or DB behavior.
const frames = [
  "B-before-rating-click-pax",
  "B-captured-low-rating-case-pax",
].map((name) => ({ name, contentType: "image/png", body: Buffer.from(name) }));
const first = {
  order_id: orderId,
  payment_id: `pax-payment:${orderId}`,
  amount_minor: "8500",
  payment_status: "failed",
  attempt_count: 1,
};
const second = {
  ...first,
  amount_minor: 8500,
  payment_status: "captured",
  attempt_count: 2,
  score: 1,
};
const paid = { orderId, text: "付款完成" };
function evidence() {
  const { send, stop } = observe();
  send()(201);
  return { click: paid, confirmation: paid, post: stop() };
}

describe("UC11 same-order evidence", () => {
  const payments = { first, second };
  it.each(["付款完成", "正在確認付款狀態"])(
    "allows %s followed by confirmation",
    (text) => {
      verifyRatingEvidence(
        orderId,
        { ...evidence(), click: { orderId, text } },
        payments,
        frames,
      );
    },
  );

  it.each([
    { click: null },
    { click: { orderId, text: "扣款失敗" } },
    { click: { orderId: other, text: "付款完成" } },
    { confirmation: null },
    { confirmation: { orderId: other, text: "付款完成" } },
    { confirmation: { orderId, text: "正在確認付款狀態" } },
    { confirmation: { orderId, text: "扣款失敗" } },
  ])("rejects a missing, stale or mismatched phase %j", (change) => {
    expect(() =>
      verifyRatingEvidence(
        orderId,
        { ...evidence(), ...change },
        payments,
        frames,
      ),
    ).toThrow("UC11");
  });

  it.each([[], [409], [201, 201]])(
    "rejects an invalid POST sequence %#",
    (...statuses) => {
      const { send, stop } = observe();
      for (const status of statuses) send()(status);
      expect(() =>
        verifyRatingEvidence(
          orderId,
          { click: paid, confirmation: paid, post: stop() },
          payments,
          frames,
        ),
      ).toThrow("POST");
    },
  );

  it("rejects an additional rating for another ride without recording its UUID", () => {
    const { send, stop } = observe();
    send()(201);
    send(origin + path.replace(orderId, other))(201);
    const post = stop();
    expect(post).toMatchObject({ count: 1, status: 201, otherRidePost: true });
    expect(JSON.stringify(post)).not.toContain(other);
    expect(() =>
      verifyRatingEvidence(
        orderId,
        { click: paid, confirmation: paid, post },
        payments,
        frames,
      ),
    ).toThrow("POST");
  });

  it.each(["before", "after", "alone"])(
    "counts a query-bearing POST %s without using its response as evidence",
    (position) => {
      const { send, stop } = observe();
      if (position === "after") send()(201);
      send(origin + path + "?retry=1")(201);
      if (position === "before") send()(201);
      const post = stop();
      expect(post).toEqual({
        method: "POST",
        path,
        count: position === "alone" ? 1 : 2,
        status: position === "alone" ? null : 201,
        otherRidePost: false,
      });
      expect(() =>
        verifyRatingEvidence(
          orderId,
          { click: paid, confirmation: paid, post },
          payments,
          frames,
        ),
      ).toThrow("POST");
    },
  );

  it("ignores other origins and GETs beside one successful rating", () => {
    const { send, stop } = observe();
    const rating = send();
    send("https://another.example" + path)(409);
    send("https://another.example" + path.replace(orderId, other))(409);
    send(origin + path + "?retry=1", "GET")(409);
    rating(201);
    verifyRatingEvidence(
      orderId,
      { click: paid, confirmation: paid, post: stop() },
      payments,
      frames,
    );
  });

  it.each([
    { order_id: other },
    { payment_id: `pax-payment:${other}` },
    { attempt_count: 2 },
    { payment_status: "captured" },
  ])("requires the same original failed first attempt %j", (change) => {
    expect(() =>
      verifyRatingEvidence(
        orderId,
        evidence(),
        { first: { ...first, ...change }, second },
        frames,
      ),
    ).toThrow("readback");
  });

  it.each([
    { order_id: other },
    { payment_id: `pax-payment:${other}` },
    { attempt_count: 3 },
    { amount_minor: 10500 },
    { payment_status: "failed" },
    { score: 2 },
  ])("rejects a mismatched payment or score %j", (change) => {
    expect(() =>
      verifyRatingEvidence(
        orderId,
        evidence(),
        { first, second: { ...second, ...change } },
        frames,
      ),
    ).toThrow("readback");
  });

  it("requires both original frames and rejects reusing the confirmation picture", () => {
    for (const images of [
      frames.slice(1),
      frames.slice(0, 1),
      [...frames, frames[0]!],
      frames.map((frame) => ({ ...frame, body: Buffer.from(frames[1]!.body) })),
    ]) {
      expect(() =>
        verifyRatingEvidence(orderId, evidence(), payments, images),
      ).toThrow("UC11");
    }
  });
});
