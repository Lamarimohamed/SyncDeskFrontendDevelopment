#!/usr/bin/env bash
set -euo pipefail

GIT_COMMIT="${GIT_COMMIT:-$(git rev-parse --short HEAD 2>/dev/null || echo unknown)}"
export GIT_COMMIT

cleanup() {
  docker compose --profile experiment down -v
}
trap cleanup EXIT

docker compose --profile experiment config --quiet
docker compose --profile experiment build
docker compose up -d replica-a replica-b replica-c

# Wait for all three replicas to become healthy
for service in replica-a replica-b replica-c; do
  for attempt in $(seq 1 30); do
    if docker compose exec -T "$service" node -e "fetch('http://127.0.0.1:8787/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" 2>/dev/null; then
      echo "$service: healthy"
      break
    fi
    if [ "$attempt" -eq 30 ]; then
      echo "$service: failed healthcheck" >&2
      exit 1
    fi
    sleep 1
  done
done

docker compose ps

BASE_SEED="${BASE_SEED:-20261103}"
PARTITION_SEED="${PARTITION_SEED:-20261104}"

echo "=== Experiment 1: Initial 3-replica run (seed ${BASE_SEED}) ==="
docker compose run --rm --no-deps -e EXPERIMENT_SEED="${BASE_SEED}" experiment-runner

echo "=== Fault 1: Restart replica-b ==="
docker compose restart replica-b
for attempt in $(seq 1 20); do
  if docker compose exec -T replica-b node -e "fetch('http://127.0.0.1:8787/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" 2>/dev/null; then
    break
  fi
  sleep 1
done
docker compose run --rm --no-deps -e EXPERIMENT_SEED="${BASE_SEED}" experiment-runner

echo "=== Fault 2: Network disconnect replica-c ==="
OFFLINE_CONTAINER="$(docker compose ps -q replica-c)"
docker network disconnect syncdesk "$OFFLINE_CONTAINER"
reconnect() {
  docker network connect --alias replica-c syncdesk "$OFFLINE_CONTAINER" 2>/dev/null || true
}
trap 'reconnect; cleanup' EXIT

echo "Verifying replica-c is unreachable from syncdesk network..."
if docker compose run --rm --no-deps experiment-runner node -e "fetch('http://replica-c:8787/health', { signal: AbortSignal.timeout(1500) }).then(() => process.exit(0)).catch(() => process.exit(1))" 2>/dev/null; then
  echo "ERROR: replica-c was unexpectedly reachable while disconnected!" >&2
  exit 1
fi
echo "Confirmed: replica-c is isolated from syncdesk network."

echo "=== Partition writes on replica-a and replica-b (seed ${PARTITION_SEED}) ==="
docker compose run --rm --no-deps -e EXPERIMENT_SEED="${PARTITION_SEED}" -e REPLICA_URLS="http://replica-a:8787,http://replica-b:8787" experiment-runner

echo "=== Reconnect replica-c and verify 3-replica convergence ==="
docker network connect --alias replica-c syncdesk "$OFFLINE_CONTAINER"
trap cleanup EXIT

docker compose run --rm --no-deps -e EXPERIMENT_SEED="${PARTITION_SEED}" experiment-runner
