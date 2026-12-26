#!/usr/bin/env bash
# benchmarks/run-docker-benchmarks.sh
# Launches the 4-container Hybrid WAN/LAN cluster (1 Cloud Manager + 3 Staff Replicas),
# executes Schedules A, B, and C via benchmarks/run-benchmarks.ts --topology=docker,
# logs raw CSV/JSON artifacts into benchmarks/logs/, and tears down cleanly.

set -euo pipefail

GIT_COMMIT="${GIT_COMMIT:-$(git rev-parse --short HEAD 2>/dev/null || echo unknown)}"
export GIT_COMMIT

BENCH_IMAGE="syncdeskfrontenddevelopment-benchmark-node:local"
BASE_BENCH_IMAGE="syncdeskfrontenddevelopment-benchmark-base:local"

cleanup() {
  bash benchmarks/netem-faults.sh clear heal --allow-fallback >/dev/null 2>&1 || true
  docker compose --profile benchmark down -v >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "[benchmark-docker] Validating docker-compose benchmark profile..."
docker compose --profile benchmark config --quiet

echo "[benchmark-docker] Preparing benchmark-node image (${BENCH_IMAGE})..."
if docker image inspect "${BASE_BENCH_IMAGE}" >/dev/null 2>&1; then
  DOCKER_BUILDKIT=0 docker build -q -t "${BENCH_IMAGE}" -f - . >/dev/null <<EOF
FROM ${BASE_BENCH_IMAGE}
COPY src/backend ./src/backend
COPY benchmarks ./benchmarks
EOF
elif docker image inspect "${BENCH_IMAGE}" >/dev/null 2>&1; then
  docker tag "${BENCH_IMAGE}" "${BASE_BENCH_IMAGE}"
  DOCKER_BUILDKIT=0 docker build -q -t "${BENCH_IMAGE}" -f - . >/dev/null <<EOF
FROM ${BASE_BENCH_IMAGE}
COPY src/backend ./src/backend
COPY benchmarks ./benchmarks
EOF
elif ! docker compose --profile benchmark build cloud-manager 2>/dev/null; then
  if docker image inspect syncdeskfrontenddevelopment-backend:latest >/dev/null 2>&1; then
    echo "[benchmark-docker] Registry rate-limited; layering benchmark-node on cached local backend image..."
    DOCKER_BUILDKIT=0 docker build -t "${BASE_BENCH_IMAGE}" -f - . <<'EOF'
FROM syncdeskfrontenddevelopment-backend:latest
USER root
RUN apt-get update -qq \
  && apt-get install -y --no-install-recommends iproute2 iputils-ping \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /app/benchmarks/logs
EXPOSE 8787
CMD ["node", "--experimental-transform-types", "--loader", "./src/backend/api/ts-loader.mjs", "benchmarks/replica-node-server.ts"]
EOF
    DOCKER_BUILDKIT=0 docker build -q -t "${BENCH_IMAGE}" -f - . >/dev/null <<EOF
FROM ${BASE_BENCH_IMAGE}
COPY src/backend ./src/backend
COPY benchmarks ./benchmarks
EOF
  else
    docker compose --profile benchmark build cloud-manager
  fi
fi

echo "[benchmark-docker] Starting 1 Cloud Manager + 3 Staff Replicas across syncdesk_wan, syncdesk_lan, and syncdesk_mgmt..."
docker compose --profile benchmark up -d --no-build cloud-manager staff-replica-1 staff-replica-2 staff-replica-3

PORTS=(
  "${CLOUD_MANAGER_PORT:-18880}"
  "${STAFF_REPLICA_1_PORT:-18881}"
  "${STAFF_REPLICA_2_PORT:-18882}"
  "${STAFF_REPLICA_3_PORT:-18883}"
)

for port in "${PORTS[@]}"; do
  healthy=0
  for _ in $(seq 1 40); do
    if node -e "fetch('http://127.0.0.1:${port}/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" 2>/dev/null; then
      healthy=1
      break
    fi
    sleep 0.5
  done
  if [[ "$healthy" -ne 1 ]]; then
    echo "[benchmark-docker] ERROR: Node on port ${port} failed healthcheck." >&2
    exit 1
  fi
done

echo "[benchmark-docker] Probing Linux kernel tc-netem capability..."
bash benchmarks/netem-faults.sh probe

echo "[benchmark-docker] Running multi-replica benchmark suite..."
node --experimental-transform-types --loader ./src/backend/api/ts-loader.mjs \
  benchmarks/run-benchmarks.ts --topology=docker "$@"
