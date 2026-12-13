import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { redirectSystemPath } from "../../app/+native-intent";
import {
  subscribeToDriverActivation,
  takeDriverActivationToken,
} from "../../lib/driver-activation-link";

const origin = "https://api.smarttransport.tw";
const path = "/driver-activate";
const token = "Wnz37BU1-I3JaaQrSBWB0MChBq0Q-PPJgElR8L6b618";

describe("native driver approval deep link", () => {
  beforeEach(() => {
    takeDriverActivationToken();
  });

  it("strips the credential from cold-launch router state and transfers it once", () => {
    const route = redirectSystemPath({
      path: origin + path + "#token=" + token,
      initial: true,
    });

    expect(route).toBe(path);
    expect(takeDriverActivationToken()).toBe(token);
    expect(takeDriverActivationToken()).toBeNull();
  });

  it("notifies a focused activation route about a warm link", () => {
    const listener = vi.fn(takeDriverActivationToken);
    const unsubscribe = subscribeToDriverActivation(listener);
    try {
      redirectSystemPath({
        path: origin + path + "#token=" + token,
        initial: false,
      });
      expect(listener).toHaveReturnedWith(token);
      expect(takeDriverActivationToken()).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it.each([
    origin + path + "?token=" + token,
    origin + path + "#token=012345",
    origin + path + "#token=" + token + "&token=" + token,
    "https://api.smarttransport.tw.example.org" + path + "#token=" + token,
    "https://api.smarttransport.tw@" + "example.org" + path + "#token=" + token,
    "http://api.smarttransport.tw" + path + "#token=" + token,
    "drts-driver://" + path + "#token=" + token,
  ])("never stages unverified, query, short, or ambiguous proofs", (url) => {
    redirectSystemPath({ path: url, initial: true });
    expect(takeDriverActivationToken()).toBeNull();
  });

  it("keeps unrelated links and routes intact", () => {
    const link = "drts-driver://trip?taskId=task-1";
    expect(redirectSystemPath({ path: link, initial: false })).toBe(link);
  });
});

describe("review web activation", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each(["", "/review-driver"])("consumes the fragment once at the activation URL under %s", (basePath) => {
    vi.stubEnv("EXPO_PUBLIC_REVIEW_DEMO", "true");
    vi.stubEnv("EXPO_PUBLIC_REVIEW_BASE_PATH", basePath);
    const pathname = basePath + path;
    const location = { pathname, search: "", hash: "#token=" + token };
    const replaceState = vi.fn(() => { location.hash = ""; });
    vi.stubGlobal("window", { location, history: { state: null, replaceState } });

    expect(takeDriverActivationToken()).toBe(token);
    expect(replaceState).toHaveBeenCalledWith(null, "", pathname);
    expect(takeDriverActivationToken()).toBeNull();
  });

  it("does not redeem fragments outside the review web build", () => {
    vi.stubEnv("EXPO_PUBLIC_REVIEW_DEMO", "false");
    vi.stubGlobal("window", {
      location: { pathname: path, search: "", hash: "#token=" + token },
    });
    expect(takeDriverActivationToken()).toBeNull();
  });
});
