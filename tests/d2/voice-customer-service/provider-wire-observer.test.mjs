import assert from "node:assert/strict";
import { test } from "node:test";
import { installProviderWireObserver } from "../../../tools/voice-d2-live-provider/provider-wire-observer.mjs";

test("installProviderWireObserver forwards every event from subscribe to report, in order, and returns subscribe's own unsubscribe", () => {
  const delivered = [];
  let unsubscribeCalled = false;
  const fakeSubscribe = (observer) => {
    observer({ event_type: "provider_connected" });
    observer({ event_type: "response_create" });
    return () => {
      unsubscribeCalled = true;
    };
  };
  const unsubscribe = installProviderWireObserver({
    subscribe: fakeSubscribe,
    report: (event) => delivered.push(event),
  });
  assert.deepEqual(delivered, [
    { event_type: "provider_connected" },
    { event_type: "response_create" },
  ]);
  assert.equal(unsubscribeCalled, false);
  unsubscribe();
  assert.equal(unsubscribeCalled, true);
});

test("installProviderWireObserver never lets a report() failure reach the real connection", () => {
  let deliveredCount = 0;
  const fakeSubscribe = (observer) => {
    observer({ event_type: "a" });
    observer({ event_type: "b" });
    return () => {};
  };
  assert.doesNotThrow(() => {
    installProviderWireObserver({
      subscribe: fakeSubscribe,
      report: () => {
        deliveredCount += 1;
        throw new Error("boom");
      },
    });
  });
  assert.equal(deliveredCount, 2);
});

test("installProviderWireObserver never calls report before subscribe invokes the observer", () => {
  let subscribed = false;
  let reportedBeforeSubscribe = false;
  installProviderWireObserver({
    subscribe: () => {
      subscribed = true;
      return () => {};
    },
    report: () => {
      if (!subscribed) reportedBeforeSubscribe = true;
    },
  });
  assert.equal(reportedBeforeSubscribe, false);
});
