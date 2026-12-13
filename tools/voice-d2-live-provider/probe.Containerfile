# syntax=docker/dockerfile:1.7

ARG NODE_VERSION=22-alpine
FROM node:${NODE_VERSION} AS base

LABEL org.opencontainers.image.source="drts-fleet-platform" \
      org.opencontainers.image.title="drts-voice-d2-live-provider-harness" \
      org.opencontainers.image.description="Hosted D2 live-provider verification harness running unmodified candidate voice-media-worker"

ENV CI=1 \
    HUSKY=0 \
    PNPM_HOME=/root/.local/share/pnpm
ENV PATH=$PNPM_HOME:/node_modules/.bin:$PATH

RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

WORKDIR /workspace

FROM base AS deps

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json ./
COPY patches/ patches/
COPY packages/ packages/
COPY apps/voice-media-worker/package.json apps/voice-media-worker/

RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

FROM deps AS build

COPY apps/voice-media-worker/ apps/voice-media-worker/
COPY tsconfig.base.json .

RUN pnpm --filter @drts/contracts build && \
    pnpm --filter @drts/voice-media-worker build

RUN pnpm --filter @drts/voice-media-worker --prod deploy --legacy --config.allow-unused-patches=true /deploy/worker

FROM node:${NODE_VERSION} AS runtime

RUN apk add --no-cache postgresql-client

ENV NODE_ENV=production \
    D2_CANDIDATE_ROOT=/app/candidate \
    D2_WORKER_ENTRYPOINT=/app/worker/dist/server.js \
    D2_COHORT_SCHEMA_PATH=/app/fixtures/cohort-report.schema.json \
    D2_OUTPUT_DIR=/tmp/voice-d2-output

WORKDIR /app

# Unmodified candidate worker build & flat production node_modules
COPY --from=build /deploy/worker/node_modules ./worker/node_modules
COPY --from=build /deploy/worker/package.json ./worker/package.json
COPY --from=build /workspace/apps/voice-media-worker/dist ./worker/dist

# Read-only candidate source subset for VA-A01/A02/A05/migration inspection
COPY packages/contracts/src/voice-agent-tools.ts ./candidate/packages/contracts/src/voice-agent-tools.ts
COPY apps/voice-media-worker/src/ ./candidate/apps/voice-media-worker/src/
COPY apps/api/src/modules/voice-booking/voice-booking.controller.ts ./candidate/apps/api/src/modules/voice-booking/voice-booking.controller.ts
COPY apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts ./candidate/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts
COPY infra/migrations/ ./candidate/infra/migrations/

# Schema fixture and harness modules mounted via explicit build-contexts
COPY --from=fixtures cohort-report.schema.json ./fixtures/cohort-report.schema.json
COPY --from=prepared voice-no-pbx-acceptance/scenario-inputs.json /tests/fixtures/voice-no-pbx-acceptance/scenario-inputs.json
COPY --from=prepared voice-customer-service/cases-86.json /tests/fixtures/voice-customer-service/cases-86.json
COPY --from=harness . ./harness/

ENTRYPOINT ["node", "/app/harness/job-runner.mjs"]
