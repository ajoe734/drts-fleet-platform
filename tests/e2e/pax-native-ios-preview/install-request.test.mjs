import test from "node:test";
import assert from "node:assert/strict";
import { matchesInstallRequest } from "./verify_install_page.mjs";

const expected =
  "https://api.expo.dev/v2/projects/project/builds/build/manifest.plist";
const action = "itms-services://?action=download-manifest";

test("accepts the Expo semicolon separator and a URL-encoded manifest", () => {
  assert.equal(
    matchesInstallRequest(action + ";url=" + expected, expected),
    true,
  );
  assert.equal(
    matchesInstallRequest(
      action + "&url=" + encodeURIComponent(expected),
      expected,
    ),
    true,
  );
});
test("rejects a stale handoff, a wrong scheme, and conflicting parameters", () => {
  assert.equal(
    matchesInstallRequest(
      action + ";url=" + expected.replace("/build/", "/old/"),
      expected,
    ),
    false,
  );
  assert.equal(
    matchesInstallRequest(
      action.replace("itms-services", "https") + ";url=" + expected,
      expected,
    ),
    false,
  );
  assert.equal(
    matchesInstallRequest(
      action + ";url=" + expected + "&url=" + expected,
      expected,
    ),
    false,
  );
});
