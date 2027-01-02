#!/usr/bin/env bash
# Run from the repo root after building @drts/control-plane-auth.
# No host database, port, or persistent volume. Only this run owns the socket.
set -euo pipefail
work=$(mktemp -d)
container=
cleanup() {
  if [[ -n "$container" ]]; then docker rm -fv "$container" >/dev/null; fi
  rm -rf "$work"
}
trap cleanup EXIT
mkdir -m 777 "$work/socket"
container=$(docker run -d --network none --tmpfs /var/lib/postgresql/data \
  --mount "type=bind,src=$work/socket,dst=/socket" \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgis/postgis:16-3.4 \
  -c listen_addresses= -c unix_socket_directories=/var/run/postgresql,/socket)
for _ in {1..60}; do
  if [[ $(docker exec "$container" cat /proc/1/comm) == postgres ]] &&
     docker exec "$container" pg_isready -q -h /socket -U postgres; then
    break
  fi
  sleep 0.5
done
export LC_ALL=C
migrations=(infra/migrations/V*.sql)
for migration in "${migrations[@]}"; do cat "$migration"; echo; done |
  timeout 100 docker exec -i "$container" psql -Xq -h /socket -U postgres -v ON_ERROR_STOP=1 >/dev/null
echo "Applied ${#migrations[@]} migrations on $(docker exec "$container" postgres -V) for $(git rev-parse HEAD)"
C096_PG_SOCKET="$work/socket" timeout 150 node_modules/.bin/vitest run \
  tests/unit/public-info-version-canonical-ack-20261015/placard-postgres.test.ts \
  --no-file-parallelism --testTimeout=120000
