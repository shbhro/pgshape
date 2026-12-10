#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEMO_DIR="${ROOT_DIR}/examples/demo-pr"
IMAGE="${PGSHAPE_SHADOW_IMAGE:-ghcr.io/shbhro/pgshape-shadow:18}"
CONTAINER="pgshape-demo-$$"

cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if [ ! -f "${ROOT_DIR}/dist/cli.js" ]; then
  echo "Building PGShape CLI..."
  npm --prefix "$ROOT_DIR" run build
fi

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "Pulling 0-row shadow image (${IMAGE})..."
  if ! docker pull "$IMAGE"; then
    echo "Prebuilt image ${IMAGE} unavailable; building locally from docker/Dockerfile.shadow..."
    IMAGE="pgshape-shadow-local:18"
    docker build \
      -f "${ROOT_DIR}/docker/Dockerfile.shadow" \
      --build-arg PG_MAJOR=18 \
      --build-arg HYPOPG_VERSION=1.4.6 \
      -t "$IMAGE" \
      "${ROOT_DIR}/docker"
  fi
fi

echo "Starting 0-row PG 18 shadow container (${CONTAINER})..."
docker run -d \
  --name "$CONTAINER" \
  --tmpfs /var/lib/postgresql:rw,size=512m \
  --shm-size=512mb \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=pgshape_demo \
  -p 127.0.0.1::5432 \
  "$IMAGE" >/dev/null

HOST_PORT="$(docker port "$CONTAINER" 5432/tcp | head -n 1 | awk -F: '{print $NF}')"
SHADOW_URL="postgresql://postgres:postgres@127.0.0.1:${HOST_PORT}/pgshape_demo"

for _ in $(seq 1 30); do
  if docker exec "$CONTAINER" psql -h 127.0.0.1 -U postgres -d pgshape_demo -c 'SELECT 1' >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo "Hydrating 0-row shadow DB with 1.5M-row Zero-PII stats..."
node "${ROOT_DIR}/dist/cli.js" hydrate \
  --url "$SHADOW_URL" \
  --schema "${DEMO_DIR}/db/schema.sql" \
  --shape "${DEMO_DIR}/db/prod.pgshape" \
  --verify-hook

echo "Running PGShape diff (before/orders.repo.ts -> after/orders.repo.ts)..."
node "${ROOT_DIR}/dist/cli.js" diff \
  --url "$SHADOW_URL" \
  --shape "${DEMO_DIR}/db/prod.pgshape" \
  --base-files "${DEMO_DIR}/before/orders.repo.ts" \
  --pr-files "${DEMO_DIR}/after/orders.repo.ts" \
  --comment-out "${DEMO_DIR}/actual-pr-comment.md"

echo ""
echo "=== Generated PR Comment (${DEMO_DIR}/actual-pr-comment.md) ==="
cat "${DEMO_DIR}/actual-pr-comment.md"
