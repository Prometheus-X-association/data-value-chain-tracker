#!/usr/bin/env bash
# Container restart test (robustness evidence). Run against a running stack: make up && make test-restart
#
# 1. Waits until core-api, trace-api, incentive-api and mongodb are healthy.
# 2. Records state through the public gateway: a trace event (TRACE_API_TOKEN from .env) and the
#    resulting graph nodes, read back with the first login of config/dev-credentials.local.txt.
# 3. For each service: simulates a crash (SIGKILL of the container's main process) and checks that
#    Docker restarts it (restart: unless-stopped) and it becomes healthy again; then does the same
#    for a "docker compose restart".
# 4. Checks that the recorded state survived (mongo_data_secure volume) and the probes answer 200.
#
# Crash method: "docker compose kill" is treated by Docker as a manual stop, so the restart policy
# never fires, and "kill -9 1" inside a container is ignored by the kernel (PID 1 of a namespace).
# The crash is therefore delivered from the host PID namespace by a short-lived privileged helper
# container (same effect as the OOM killer or a segfault). The helper reuses the core-api image.
set -euo pipefail

cd "$(dirname "$0")/.."

COMPOSE=(docker compose -f "${DOCKER_COMPOSE_FILE:-docker-compose.yml}")
SERVICES=(${RESTART_TEST_SERVICES:-core-api trace-api incentive-api mongodb})
TIMEOUT="${RESTART_TEST_TIMEOUT:-90}"
CREDENTIALS_FILE=config/dev-credentials.local.txt

env_value() {
  grep -E "^$1=" .env | tail -n1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'
}

[[ -f .env ]] || { echo "Missing .env - run 'make init' and 'make up' first" >&2; exit 1; }
[[ -f "$CREDENTIALS_FILE" ]] || { echo "Missing $CREDENTIALS_FILE - run 'make init' first" >&2; exit 1; }

PUBLIC_PORT="$(env_value PUBLIC_PORT)"
BASE="http://localhost:${PUBLIC_PORT:-3000}"
TRACE_API_TOKEN="$(env_value TRACE_API_TOKEN)"
read -r LOGIN_USER LOGIN_PASSWORD ORG_A < <(grep -v '^#' "$CREDENTIALS_FILE" | sed -n 1p)
ORG_B="$(grep -v '^#' "$CREDENTIALS_FILE" | sed -n 2p | cut -f3)"

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

now_ms() { date +%s%3N; }
container_of() { "${COMPOSE[@]}" ps -q "$1"; }
state_of() { docker inspect -f "{{$2}}" "$(container_of "$1")"; }
health_of() { state_of "$1" 'if .State.Health}}{{.State.Health.Status}}{{else}}none{{end'; }

# Reads a top-level field of the JSON document on stdin.
json_field() {
  node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{const v=JSON.parse(s)[process.argv[1]];console.log(typeof v==="object"?JSON.stringify(v):v)})' "$1"
}

wait_healthy() {
  local service="$1" deadline=$(( $(date +%s) + TIMEOUT ))
  until [[ "$(health_of "$service" 2>/dev/null)" == healthy ]]; do
    (( $(date +%s) < deadline )) || return 1
    sleep 1
  done
}

wait_stack_healthy() {
  local service
  for service in "${SERVICES[@]}"; do
    wait_healthy "$service" || { echo "  $service did not become healthy within ${TIMEOUT}s" >&2; return 1; }
  done
}

# Waits until the service runs as a new process (StartedAt changed) and is healthy again.
wait_recovered() {
  local service="$1" started_before="$2" deadline=$(( $(date +%s) + TIMEOUT ))
  until [[ "$(state_of "$service" .State.StartedAt)" != "$started_before" && "$(health_of "$service")" == healthy ]]; do
    (( $(date +%s) < deadline )) || return 1
    sleep 0.5
  done
}

crash() {
  local pid
  pid="$(state_of "$1" .State.Pid)"
  docker run --rm --pid=host --privileged --user 0 --network none --entrypoint kill "$KILL_IMAGE" -9 "$pid"
}

login() {
  curl -fsS -c "$WORK_DIR/cookies" -o /dev/null -X POST "$BASE/api/auth/login" \
    -H 'Content-Type: application/json' \
    -d "$(node -e 'console.log(JSON.stringify({username:process.argv[1],password:process.argv[2]}))' "$LOGIN_USER" "$LOGIN_PASSWORD")"
}

# Prints "<visible node count> <nodes of the recorded event>".
graph_state() {
  curl -fsS -b "$WORK_DIR/cookies" "$BASE/api/data" |
    node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{const n=JSON.parse(s);console.log(n.length,n.filter((x)=>x.dataId===process.argv[1]).length)})' "$EVENT_ID"
}

RESULTS=()
FAILED=0
record() {
  RESULTS+=("$(printf '%-14s %-22s %-6s %s' "$1" "$2" "$3" "$4")")
  [[ "$3" == PASS ]] || FAILED=1
}

echo "== 1. Waiting for a healthy stack (timeout ${TIMEOUT}s)"
wait_stack_healthy
KILL_IMAGE="$(state_of core-api .Config.Image)"

echo "== 2. Recording state through the gateway ($BASE)"
EVENT_ID="dvct-restart-test-$(date +%s)"
EVENT="$(node -e '
const [id, a, b] = process.argv.slice(1);
console.log(JSON.stringify({
  dvctId: id, contractId: "dvct-restart-test", useCaseContractTitle: "DVCT restart test", dataId: id,
  dataProviderId: a, dataConsumerId: b, factorCheck: true, reachEndFlow: false, providerUrl: "n/a",
  currentParticipantId: a, nextParticipantId: b, useCaseId: "dvct-restart-test", useCaseName: "dvct-restart-test",
  dataQualityCheck: "n/a", participantShare: [{ participantId: a, numOfShare: 1 }, { participantId: b, numOfShare: 1 }],
}));' "$EVENT_ID" "$ORG_A" "$ORG_B")"
JOB="$(curl -fsS -X POST "$BASE/trace-api/api/run-script?wait=30" -H "Authorization: Bearer $TRACE_API_TOKEN" \
  -H 'Content-Type: application/json' -d "$EVENT")"
JOB_ID="$(json_field jobId <<<"$JOB")"
[[ "$(json_field status <<<"$JOB")" == succeeded ]] || { echo "Trace event did not succeed: $JOB" >&2; exit 1; }
login
read -r NODES_BEFORE EVENT_NODES_BEFORE < <(graph_state)
echo "  event $EVENT_ID -> job $JOB_ID, $EVENT_NODES_BEFORE nodes; $NODES_BEFORE nodes visible to $LOGIN_USER"

echo "== 3. Crash and restart each service"
for service in "${SERVICES[@]}"; do
  restarts_before="$(state_of "$service" .RestartCount)"
  started_before="$(state_of "$service" .State.StartedAt)"
  echo "  $service: SIGKILL of the main process"
  start="$(now_ms)"
  crash "$service"
  if wait_recovered "$service" "$started_before" && (( $(state_of "$service" .RestartCount) > restarts_before )); then
    record "$service" "crash (SIGKILL)" PASS "healthy after $(( ($(now_ms) - start) ))ms, restarted by Docker"
  else
    record "$service" "crash (SIGKILL)" FAIL "not restarted/healthy within ${TIMEOUT}s"
    "${COMPOSE[@]}" start "$service" >/dev/null 2>&1 || true
  fi
  wait_stack_healthy || record "$service" "stack after crash" FAIL "dependent services unhealthy"

  started_before="$(state_of "$service" .State.StartedAt)"
  echo "  $service: docker compose restart"
  start="$(now_ms)"
  "${COMPOSE[@]}" restart "$service" >/dev/null 2>&1
  if wait_recovered "$service" "$started_before"; then
    record "$service" "docker compose restart" PASS "healthy after $(( ($(now_ms) - start) ))ms"
  else
    record "$service" "docker compose restart" FAIL "not healthy within ${TIMEOUT}s"
  fi
  wait_stack_healthy || record "$service" "stack after restart" FAIL "dependent services unhealthy"
done

echo "== 4. Checking persisted state and probes"
if login && read -r NODES_AFTER EVENT_NODES_AFTER < <(graph_state) &&
  (( EVENT_NODES_AFTER == EVENT_NODES_BEFORE && NODES_AFTER >= NODES_BEFORE )); then
  record "core graph" "persistence" PASS "$EVENT_NODES_AFTER event nodes, $NODES_AFTER nodes visible (before: $NODES_BEFORE)"
else
  record "core graph" "persistence" FAIL "event nodes ${EVENT_NODES_AFTER:-?} (expected $EVENT_NODES_BEFORE)"
fi
JOB_STATUS="$(curl -fsS "$BASE/trace-api/api/jobs/$JOB_ID" -H "Authorization: Bearer $TRACE_API_TOKEN" | json_field status || true)"
if [[ "$JOB_STATUS" == succeeded ]]; then
  record "trace jobs" "persistence" PASS "job $JOB_ID still succeeded"
else
  record "trace jobs" "persistence" FAIL "job $JOB_ID status '${JOB_STATUS}'"
fi
for path in /api/health /trace-api/health; do
  code="$(curl -s -o /dev/null -w '%{http_code}' "$BASE$path")"
  [[ "$code" == 200 ]] && record "gateway" "GET $path" PASS 200 || record "gateway" "GET $path" FAIL "$code"
done
for probe in core-api:9081 trace-api:9091 incentive-api:3000; do
  service="${probe%%:*}"
  code="$("${COMPOSE[@]}" exec -T "$service" node -e \
    "fetch('http://127.0.0.1:${probe##*:}/health/ready').then((r)=>console.log(r.status)).catch(()=>console.log(0))")"
  [[ "$code" == 200 ]] && record "$service" "GET /health/ready" PASS 200 || record "$service" "GET /health/ready" FAIL "$code"
done

echo
echo "== Summary"
printf '%-14s %-22s %-6s %s\n' SERVICE CHECK RESULT DETAIL
printf '%s\n' "${RESULTS[@]}"
echo
if (( FAILED )); then
  echo "RESTART TEST: FAIL"
  exit 1
fi
echo "RESTART TEST: PASS"
