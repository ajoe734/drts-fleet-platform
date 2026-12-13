import { defineConfig } from "vitest/config";
import root from "../../../vitest.config";

export default defineConfig({
  ...root,
  test: {
    include: [
      "tests/unit/voice-r03-geo-google-destinations-20261211/provider.test.ts",
      "tests/unit/voice-r03-geo-google-destinations-20261211/bridge.test.ts",
      "apps/api/tests/unit/google-geo.provider.test.ts",
      "apps/api/tests/unit/geo.service.test.ts",
    ],
    maxWorkers: 1,
  },
});
