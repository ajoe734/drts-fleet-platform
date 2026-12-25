import { Controller, Get } from "@nestjs/common";
import { SkipThrottle } from "@nestjs/throttler";

import { OpenRoute } from "../common/auth";
import { buildMapProviderHealthReport } from "../common/map-provider";
import { RATE_LIMIT_SKIP_DEFAULT } from "../common/throttling/rate-limit.constants";

import { getCandidateSha } from "../common/candidate-sha.middleware";

export function buildHealthPayload(env: NodeJS.ProcessEnv = process.env) {
  return {
    service: "api",
    status: "ok",
    candidateSha: getCandidateSha(env),
    // Only DRTS_ENV names the deployment. The API image always sets
    // NODE_ENV=production, so NODE_ENV and APP_ENV must not fill in for it.
    environment: env.DRTS_ENV?.trim() || "unknown",
    mode: "phase1_foundation",
    execution_mode: "supervisor_managed_execution",
    timestamp: new Date().toISOString(),
    mapProvider: buildMapProviderHealthReport(env),
  };
}

@Controller("health")
@SkipThrottle(RATE_LIMIT_SKIP_DEFAULT)
export class HealthController {
  @OpenRoute()
  @Get()
  getHealth() {
    return buildHealthPayload();
  }
}
