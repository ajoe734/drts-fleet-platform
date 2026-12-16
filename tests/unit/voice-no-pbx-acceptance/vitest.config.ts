import { defineConfig } from "vitest/config";
import root from "../../../vitest.config";

export default defineConfig({
  ...root,
  test: {
    environment: "node",
    include: [
      "tests/unit/voice-no-pbx-acceptance/*.test.ts",
      "tests/unit/voice-customer-service/confirm.test.ts",
      "tests/unit/voice-customer-service/geo.test.ts",
      "tests/unit/voice-customer-service/contract.test.ts",
      "tests/unit/voice-customer-service/book.test.ts",
      "tests/unit/voice-r03-geo-google-destinations-20261211/bridge.test.ts",
      "apps/api/tests/unit/geo.service.test.ts",
      "apps/api/tests/unit/google-geo.provider.test.ts",
    ],
    maxWorkers: 1,
    testTimeout: 10000,
    hookTimeout: 10000,
  },
});
