import { defineConfig } from "vitest/config";
import path from "node:path";
import { fleetSourceResolver } from "./tests/unit/fleet-portal-verified-principal-canonical-caller-flow-20261015/fleet-source-resolver";

export default defineConfig({
  plugins: [fleetSourceResolver(__dirname)],
  resolve: {
    alias: {
      "@drts/contracts": path.resolve(
        __dirname,
        "packages/contracts/src/index.ts",
      ),
      "@drts/control-plane-auth/review-driver-web": path.resolve(
        __dirname,
        "packages/control-plane-auth/src/review-driver-web.ts",
      ),
      "@drts/control-plane-auth": path.resolve(
        __dirname,
        "packages/control-plane-auth/src/index.ts",
      ),
      "@drts/ui-tokens": path.resolve(
        __dirname,
        "packages/ui-tokens/src/index.ts",
      ),
      "@drts/ui-web/canvas-tokens": path.resolve(
        __dirname,
        "packages/ui-web/src/canvas-tokens.ts",
      ),
      "@drts/ui-web": path.resolve(__dirname, "packages/ui-web/src/index.tsx"),
      "@drts/api-client": path.resolve(
        __dirname,
        "packages/api-client/src/index.ts",
      ),
      "@drts/passenger-client": path.resolve(
        __dirname,
        "packages/passenger-client/src/index.ts",
      ),
      "@/lib/admin-client": path.resolve(
        __dirname,
        "apps/platform-admin-web/lib/admin-client.ts",
      ),
      "@/lib/i18n": path.resolve(
        __dirname,
        "apps/platform-admin-web/lib/i18n.tsx",
      ),
      "@": path.resolve(__dirname, "apps/tenant-console-web"),
    },
  },
  oxc: false,
  esbuild: {
    jsx: "automatic",
  },
  test: {
    environment: "node",
    globals: true,
    include: [
      "tests/contract/**/*.test.ts",
      "tests/integ/**/*.test.ts",
      "tests/unit/**/*.test.ts",
      "tests/unit/**/*.test.tsx",
      "tests/integration/**/*.test.ts",
      "tests/security/**/*.test.ts",
      "tests/load/**/*.test.ts",
      "tests/e2e/**/*.test.ts",
      "tests/d2/**/*.test.ts",
    ],
  },
});
