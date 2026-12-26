#!/usr/bin/env bash
set -euo pipefail

# Runs the full 6-scenario AI voice customer service E2E suite against an
# ephemeral, isolated PostGIS 16 container using real migrations and real Nest
# domain services. Cleans up the container and anonymous volumes on exit.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../../.." && pwd)"
CONTAINER_NAME="voice-full-scenarios-e2e-pg-$$"
DB_PASS="voice_e2e_local_pw_$$"
DB_USER="postgres"
DB_NAME="voice_e2e_control"
HOST_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"

cleanup() {
  docker rm -f -v "${CONTAINER_NAME}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

avail_mb="$(df -BM --output=avail / | tail -n 1 | tr -d ' M')"
if [[ "${avail_mb}" -lt 20480 ]]; then
  echo "ERROR: free disk ${avail_mb}M < 20480M threshold" >&2
  exit 1
fi

echo "[full-scenarios-e2e] Starting isolated PostGIS container ${CONTAINER_NAME} on 127.0.0.1:${HOST_PORT}..."
docker run -d --rm \
  --name "${CONTAINER_NAME}" \
  -e "POSTGRES_USER=${DB_USER}" \
  -e "POSTGRES_PASSWORD=${DB_PASS}" \
  -e "POSTGRES_DB=${DB_NAME}" \
  -p "127.0.0.1:${HOST_PORT}:5432" \
  postgis/postgis:16-3.4 >/dev/null

ready=0
for _ in $(seq 1 60); do
  if docker exec "${CONTAINER_NAME}" pg_isready -U "${DB_USER}" -d "${DB_NAME}" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done

if [[ "${ready}" -ne 1 ]]; then
  echo "ERROR: PostgreSQL container did not become ready in time" >&2
  docker logs "${CONTAINER_NAME}" >&2 || true
  exit 1
fi

export UV_BOOKING_TEST_DATABASE_URL="postgresql://${DB_USER}:${DB_PASS}@127.0.0.1:${HOST_PORT}/${DB_NAME}"
echo "[full-scenarios-e2e] Running Vitest full-scenario + worker-HTTP E2E suites..."
cd "${REPO_ROOT}"
timeout 240s ./node_modules/.bin/vitest run \
  --reporter=verbose \
  tests/e2e/voice-audio/full-scenarios/voice-full-scenarios.hosted.test.ts \
  tests/e2e/voice-audio/full-scenarios/voice-worker-http.hosted.test.ts \
  tests/e2e/voice-audio/full-scenarios/voice-native-audio-bridge.hosted.test.ts
