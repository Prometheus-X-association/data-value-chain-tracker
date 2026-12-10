#!/usr/bin/env bash
# Runs the baseline load test against the running stack (make up): seeds the synthetic dataset
# through the gateway, then runs k6 from the official image on the compose network.
# Result: perf/results/baseline-<date>.json. See perf/README.md.
set -euo pipefail

cd "$(dirname "$0")/.."

K6_IMAGE="${K6_IMAGE:-grafana/k6:1.0.0}"
COMPOSE=(docker compose -f "${DOCKER_COMPOSE_FILE:-docker-compose.yml}")

env_value() {
  grep -E "^$1=" .env | tail -n1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'
}

[[ -f .env ]] || { echo "Missing .env - run 'make init' and 'make up' first" >&2; exit 1; }
CORE_API_CONTAINER="$("${COMPOSE[@]}" ps -q core-api)"
[[ -n "$CORE_API_CONTAINER" ]] || { echo "The stack is not running - run 'make up' first" >&2; exit 1; }

# The compose network of the running stack (<project>_core-network).
NETWORK="${PERF_NETWORK:-$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "$CORE_API_CONTAINER" | awk '{print $1}')}"
export PUBLIC_PORT="${PUBLIC_PORT:-$(env_value PUBLIC_PORT)}"
read -r PERF_USER PERF_PASSWORD _ < <(grep -v '^#' config/dev-credentials.local.txt | sed -n 1p)
RESULT_NAME="${PERF_RESULT_NAME:-baseline-$(date +%F)}"

echo "== Seeding synthetic data (PERF_SEED=${PERF_SEED:-42})"
node perf/seed.mjs --apply

echo "== Running k6 ($K6_IMAGE) on network $NETWORK, about 14 minutes"
mkdir -p perf/results
docker run --rm --network "$NETWORK" --user "$(id -u):$(id -g)" \
  -v "$PWD/perf:/perf" \
  -e TRACE_API_TOKEN="$(env_value TRACE_API_TOKEN)" \
  -e PERF_USER="$PERF_USER" -e PERF_PASSWORD="$PERF_PASSWORD" \
  -e RESULT_FILE="/perf/results/$RESULT_NAME.json" \
  -e PERF_SMOKE="${PERF_SMOKE:-0}" \
  "$K6_IMAGE" run --quiet /perf/load-test.js

echo "Results: perf/results/$RESULT_NAME.json"
