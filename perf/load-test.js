// Baseline load test (k6). Run with "make perf" (see perf/README.md); it runs on the compose
// network against the services directly, so the gateway rate limits do not apply.
//
// Scenarios run one after another so each is measured on its own:
//   health      liveness/readiness probes of the three APIs
//   reads       signed-in reads of core-api (graph, node tree, node, participant names)
//   writes      trace ingestion: POST /api/run-script, answered once the job is processed (?wait=30),
//               i.e. end-to-end latency including the job queue and the core-api writes
//   settlement  events with reachEndFlow=true, one after another (the worker settles one job at a
//               time): time until the on-chain steps (use case, shares, metadata, deposit, lock) are
//               done and the job waits for the lock period
import http from "k6/http";
import { check, fail } from "k6";
import exec from "k6/execution";
import { SharedArray } from "k6/data";

const CORE_API = __ENV.CORE_API_URL || "http://core-api:9081";
const TRACE_API = __ENV.TRACE_API_URL || "http://trace-api:9091";
const INCENTIVE_API = __ENV.INCENTIVE_API_URL || "http://incentive-api:3000";
const TRACE_TOKEN = __ENV.TRACE_API_TOKEN;
const RESULT_FILE = __ENV.RESULT_FILE || "/perf/results/latest.json";

const dataset = JSON.parse(open("/perf/data/dataset.json"));
const loadTemplates = new SharedArray("loadTemplates", () => dataset.loadTemplates);

// PERF_SMOKE=1: a one-minute run with 2 VUs to check the setup, not a measurement.
const SMOKE = __ENV.PERF_SMOKE === "1";

// 1 -> 20 VUs over 1 minute, then 20 VUs for 2 minutes.
const RAMP = SMOKE
  ? [
      { duration: "5s", target: 2 },
      { duration: "10s", target: 2 },
    ]
  : [
      { duration: "1m", target: 20 },
      { duration: "2m", target: 20 },
    ];
// Duration of the open scenarios, for their request rate. Settlement is sequential: its rate is 1 / latency.
const SCENARIO_SECONDS = SMOKE
  ? { health: 15, reads: 15, writes: 15, settlement: null }
  : { health: 180, reads: 180, writes: 180, settlement: null };
const START = SMOKE
  ? { health: "0s", reads: "20s", writes: "40s", settlement: "1m30s" }
  : { health: "0s", reads: "3m30s", writes: "7m", settlement: "10m50s" };

export const options = {
  scenarios: {
    health: { executor: "ramping-vus", exec: "health", startVUs: 1, stages: RAMP, startTime: START.health },
    reads: { executor: "ramping-vus", exec: "reads", startVUs: 1, stages: RAMP, startTime: START.reads },
    writes: {
      executor: "ramping-vus",
      exec: "writes",
      startVUs: 1,
      stages: RAMP,
      startTime: START.writes,
      gracefulStop: "40s",
    },
    settlement: {
      executor: "per-vu-iterations",
      exec: "settlement",
      vus: 1,
      iterations: SMOKE ? 2 : 8,
      maxDuration: "10m",
      startTime: START.settlement,
      gracefulStop: "70s",
    },
  },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
  // Per-scenario thresholds (derived from the first baseline run, see perf/README.md); listing a
  // scenario here also makes k6 report its sub-metrics in the summary.
  thresholds: {
    http_req_failed: ["rate<0.01"],
    checks: ["rate>0.99"],
    "http_req_duration{scenario:health}": ["p(95)<50"],
    "http_req_duration{scenario:reads}": ["p(95)<1000"],
    "http_req_duration{scenario:writes}": ["p(95)<1500"],
    // Fails in the 2026-12-10 baseline: nonce retries and lost deposit confirmations (perf/README.md).
    "http_req_duration{scenario:settlement}": ["p(95)<60000"],
    "http_req_failed{scenario:health}": ["rate<0.01"],
    "http_req_failed{scenario:reads}": ["rate<0.01"],
    "http_req_failed{scenario:writes}": ["rate<0.01"],
    "http_req_failed{scenario:settlement}": ["rate<0.01"],
    "http_reqs{scenario:health}": ["count>0"],
    "http_reqs{scenario:reads}": ["count>0"],
    "http_reqs{scenario:writes}": ["count>0"],
    "http_reqs{scenario:settlement}": ["count>0"],
  },
};

const traceHeaders = { Authorization: `Bearer ${TRACE_TOKEN}`, "Content-Type": "application/json" };

export function setup() {
  if (!TRACE_TOKEN || !__ENV.PERF_USER || !__ENV.PERF_PASSWORD) {
    fail("TRACE_API_TOKEN, PERF_USER and PERF_PASSWORD must be set (make perf sets them)");
  }
  const login = http.post(
    `${CORE_API}/api/auth/login`,
    JSON.stringify({ username: __ENV.PERF_USER, password: __ENV.PERF_PASSWORD }),
    { headers: { "Content-Type": "application/json" }, tags: { name: "setup login" } },
  );
  if (login.status !== 200) fail(`Login failed: ${login.status} ${login.body}`);
  const session = login.cookies.dvct_session[0].value;

  const graph = http.get(`${CORE_API}/api/data`, { headers: { Cookie: `dvct_session=${session}` } }).json();
  const nodeIds = graph.filter((node) => String(node.dataId).startsWith(`perf-seed-${dataset.seed}-`)).map((node) => node.nodeId);
  if (nodeIds.length === 0) fail("No seeded nodes visible - run: node perf/seed.mjs --apply");

  return { session, nodeIds, graphSize: graph.length, runId: `${Date.now()}` };
}

export function health() {
  for (const [name, url] of [
    ["core-api /health", `${CORE_API}/health`],
    ["core-api /health/ready", `${CORE_API}/health/ready`],
    ["trace-api /health/ready", `${TRACE_API}/health/ready`],
    ["incentive-api /health/ready", `${INCENTIVE_API}/health/ready`],
  ]) {
    const response = http.get(url, { tags: { name } });
    check(response, { "probe is 200": (r) => r.status === 200 });
  }
}

export function reads(data) {
  const params = (name) => ({ headers: { Cookie: `dvct_session=${data.session}` }, tags: { name } });
  const nodeId = data.nodeIds[(exec.vu.idInTest * 7919 + exec.vu.iterationInScenario) % data.nodeIds.length];

  const graph = http.get(`${CORE_API}/api/data`, params("GET /api/data"));
  check(graph, { "graph is 200": (r) => r.status === 200 });
  const tree = http.get(`${CORE_API}/api/node-tree/${encodeURIComponent(nodeId)}`, params("GET /api/node-tree/:id"));
  check(tree, { "node tree is 200": (r) => r.status === 200 });
  const node = http.get(`${CORE_API}/api/data/${encodeURIComponent(nodeId)}`, params("GET /api/data/:id"));
  check(node, { "node is 200": (r) => r.status === 200 });
  const names = http.get(`${CORE_API}/api/participant-names`, params("GET /api/participant-names"));
  check(names, { "names are 200": (r) => r.status === 200 });
}

// Unique per run, VU and iteration, so that every request is a new event (no idempotent replay).
const uniqueEvent = (template, suffix) => {
  const event = JSON.parse(JSON.stringify(template));
  event.useCaseId = `${template.useCaseId}-${suffix}`;
  event.useCaseName = event.useCaseId;
  event.dataId = `${event.useCaseId}/dataset`;
  event.dvctId = `${event.dataId}:${event.dataProviderId}`;
  return event;
};

export function writes(data) {
  const index = exec.vu.idInTest * 7919 + exec.vu.iterationInScenario;
  const event = uniqueEvent(
    loadTemplates[index % loadTemplates.length],
    `${data.runId}-${exec.vu.idInTest}-${exec.vu.iterationInScenario}`,
  );
  const response = http.post(`${TRACE_API}/api/run-script?wait=30`, JSON.stringify(event), {
    headers: traceHeaders,
    tags: { name: "POST /api/run-script?wait=30" },
    timeout: "40s",
  });
  check(response, {
    "event accepted": (r) => r.status === 200 || r.status === 202,
    "job processed": (r) => r.status < 300 && r.json("status") === "succeeded",
  });
}

export function settlement(data) {
  const event = uniqueEvent(dataset.settlementTemplate, `${data.runId}-${exec.scenario.iterationInTest}`);
  const response = http.post(`${TRACE_API}/api/run-script?wait=60`, JSON.stringify(event), {
    headers: traceHeaders,
    tags: { name: "POST /api/run-script (settlement)?wait=60" },
    timeout: "70s",
  });
  check(response, {
    "settlement accepted": (r) => r.status === 200 || r.status === 202,
    // "waiting" = on-chain steps done, the job waits for the lock period before distributing.
    "on-chain steps done": (r) => r.status < 300 && ["waiting", "succeeded"].includes(r.json("status")),
  });
}

const round = (value, digits = 1) => (value === undefined ? "-" : Number(value).toFixed(digits));

export function handleSummary(data) {
  const rows = Object.keys(SCENARIO_SECONDS).map((scenario) => {
    const duration = data.metrics[`http_req_duration{scenario:${scenario}}`]?.values || {};
    const count = data.metrics[`http_reqs{scenario:${scenario}}`]?.values.count || 0;
    const failed = data.metrics[`http_req_failed{scenario:${scenario}}`]?.values.rate || 0;
    return {
      scenario,
      requests: count,
      rps: SCENARIO_SECONDS[scenario] ? count / SCENARIO_SECONDS[scenario] : duration.avg ? 1000 / duration.avg : 0,
      p50: duration.med,
      p95: duration["p(95)"],
      p99: duration["p(99)"],
      max: duration.max,
      errorRate: failed,
    };
  });

  const lines = [
    "",
    "scenario     requests    req/s   p50 ms   p95 ms   p99 ms   max ms  errors",
    ...rows.map((row) =>
      [
        row.scenario.padEnd(11),
        String(row.requests).padStart(9),
        round(row.rps).padStart(8),
        round(row.p50).padStart(8),
        round(row.p95).padStart(8),
        round(row.p99).padStart(8),
        round(row.max).padStart(8),
        `${round(row.errorRate * 100, 2)}%`.padStart(7),
      ].join(" "),
    ),
    "",
    `checks passed: ${round((data.metrics.checks?.values.rate || 0) * 100, 2)}%`,
    `thresholds: ${Object.values(data.metrics).some((metric) => metric.thresholds && Object.values(metric.thresholds).some((t) => !t.ok)) ? "FAILED" : "passed"}`,
    "",
  ];

  // setup_data holds the session cookie: keep it out of the results file.
  const { setup_data: setupData, ...k6Summary } = data;
  const result = {
    table: rows,
    graph: setupData && { visibleNodes: setupData.graphSize, seededNodes: setupData.nodeIds.length },
    k6: k6Summary,
  };
  return { stdout: lines.join("\n"), [RESULT_FILE]: JSON.stringify(result, null, 2) };
}
