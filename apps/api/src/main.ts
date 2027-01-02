import "reflect-metadata";

import { NestFactory } from "@nestjs/core";

import { AppModule } from "./app.module";
import { getCandidateSha } from "./common/candidate-sha.middleware";
import { DatabaseService } from "./common/db";
import { registerDriverCompletionJsonMiddleware } from "./common/driver-completion-json.middleware";
import { resolveMapProviderRuntimeConfig } from "./common/map-provider";
import { validateAuthStartupConfig } from "./config/auth-startup-config";
import { buildHealthPayload } from "./health/health.controller";
import { TenantPartnerService } from "./modules/tenant-partner/tenant-partner.service";

async function bootstrap() {
  validateAuthStartupConfig(process.env);
  resolveMapProviderRuntimeConfig(process.env);

  const app = await NestFactory.create(AppModule, {
    cors: true,
  });
  app.enableShutdownHooks(["SIGTERM", "SIGINT"]);
  app.setGlobalPrefix("api", {
    exclude: [
      "health",
      "metrics",
      ".well-known/apple-app-site-association",
      ".well-known/assetlinks.json",
      "driver-activate",
    ],
  });

  registerDriverCompletionJsonMiddleware(app);

  const database = app.get(DatabaseService);
  const tenants = app.get(TenantPartnerService);
  app
    .getHttpAdapter()
    .getInstance()
    .get(
      "/api/health",
      (
        _req: unknown,
        res: {
          setHeader: (key: string, value: string) => void;
          json: (
            body: ReturnType<typeof buildHealthPayload> & {
              tenantStateReady: boolean;
            },
          ) => void;
        },
      ) => {
        res.setHeader("x-drts-candidate-sha", getCandidateSha());
        res.json({
          ...buildHealthPayload(),
          tenantStateReady: tenants.isTenantStateReady(),
        });
      },
    );

  // Keep both health routes and all request handlers off the network until
  // the startup reads finish. Local in-memory fixtures can run without PG.
  await database.runStartup(() => app.init());
  if (
    (database.isEnabled() || process.env.K_SERVICE) &&
    !tenants.isTenantStateReady()
  ) {
    throw new Error("Tenant state unavailable at startup.");
  }

  const port = Number(process.env.API_PORT ?? 3001);
  const host = process.env.API_HOST ?? "0.0.0.0";
  await app.listen(port, host);
}

void bootstrap();
