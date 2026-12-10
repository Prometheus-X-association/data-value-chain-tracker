# Baseline load test

A reproducible k6 load test of the DVCT demonstrator. It needs only Docker and Node.js (k6 runs from
the `grafana/k6:1.0.0` image).

## How to run

```bash
make init        # once: .env, config/organizations.json, config/dev-credentials.local.txt
make up          # the stack to measure
make perf        # seed + k6, about 15 minutes; writes perf/results/baseline-<date>.json
```

`make perf` ([run.sh](run.sh)) does the following:

1. `node perf/seed.mjs --apply` generates the synthetic dataset ([seed.mjs](seed.mjs)) and records it
   through the gateway. With the fixed PRNG seed (`PERF_SEED`, default 42) the result is always the same:
   100 value chains (209 trace events) starting at the first organization of
   `config/dev-credentials.local.txt`, 25 synthetic organizations and 200 event templates for the
   write scenario. Applying it again is idempotent.
2. Runs [load-test.js](load-test.js) on the compose network (`<project>_core-network`, detected from
   the running core-api container). It calls the services directly: the gateway rate limits
   (10 requests/s on `/trace-api/`, 10 sign-ins/min) would otherwise measure nginx and not the services.

Options: `PERF_SMOKE=1 make perf` is a one-minute check of the setup, not a measurement.
`PERF_SEED`, `PERF_SEED_CHAINS`, `PERF_RESULT_NAME`, `PERF_NETWORK` and `K6_IMAGE` override the defaults.

The test writes synthetic data (ids starting with `perf-`) into the stack it runs against. For a
clean, comparable baseline use a fresh, separate stack, as was done for the results below:

```bash
export COMPOSE_PROJECT_NAME=dvct-perf PUBLIC_PORT=3100
docker compose up -d --build --wait && make perf
docker compose down -v      # removes the perf stack and its data
```

## Scenarios

The scenarios run one after another, so each one is measured on its own.

| Scenario | Load | What is measured |
|---|---|---|
| `health` | 1 → 20 VUs over 1 min, 20 VUs for 2 min | `GET /health` and `/health/ready` of core-api, trace-api, incentive-api |
| `reads` | same ramp | Signed-in core-api reads per iteration: `GET /api/data`, `/api/node-tree/:id`, `/api/data/:id`, `/api/participant-names` |
| `writes` | same ramp | Trace ingestion, `POST /api/run-script?wait=30` with unique synthetic events (`reachEndFlow: false`). The response comes when the job is processed, so the latency is **end-to-end**: queue, worker, two core-api writes |
| `settlement` | 8 events, one after another | `reachEndFlow: true` with `?wait=60`: time until the on-chain steps (use case, shares, metadata, permit deposit, lock) are done |

Thresholds: `http_req_failed < 1 %`, `checks > 99 %`, and per-scenario p95 targets set at about twice the
baseline: health < 50 ms, reads < 1 s, writes < 1.5 s, settlement < 60 s.

## Results: baseline 2026-12-10

Raw k6 summary: [results/baseline-2026-12-10.json](results/baseline-2026-12-10.json).

**Environment:** a fresh stack (`dvct-perf`) on a Windows laptop with WSL2 (Ubuntu 24.04, kernel
5.10.102.1), Docker Engine 29.0.2, Compose 2.40.3, 22 logical CPUs and 16 GB RAM available to WSL. All
containers and k6 shared the machine. Images: node 20.19.0, mongo 8.0.13, Anvil (local chain, automine).
Graph read by the read scenario: 309 nodes.

| Scenario | Requests | Throughput | p50 | p95 | p99 | Max | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| health | 617,220 | 3,429 req/s | 1.2 ms | 19.6 ms | 24.9 ms | 64 ms | 0 % |
| reads | 9,832 | 54.6 req/s | 316 ms | 525 ms | 618 ms | 751 ms | 0 % |
| writes (end-to-end) | 5,372 | 29.8 events/s | 509 ms | 763 ms | 768 ms | 1,015 ms | 0 % |
| settlement | 8 | — | 60 s ¹ | 60 s ¹ | 60 s ¹ | 60 s ¹ | 0 % HTTP; 6 of 8 not done within 60 s |

¹ 60 s is the `?wait=60` limit. Two settlements finished within it; the fastest took 7.1 s.

All checks of health, reads and writes passed (617,220 + 9,832 + 10,744). Thresholds: passed for health,
reads and writes; failed for settlement (p95 60 s).

### Observed bottlenecks

1. **Settlement: one job at a time, plus two defects.** The trace-api worker runs one job at a time so that
   the operator wallet never sends two transactions at once (`trace-api/src/jobs.js`). One settlement
   needs about 7 s of chain transactions, so it handles **at most about 8 settlements per minute**, and
   trace events behind a settlement wait in the queue. Two defects make it much slower (logs of the run):
   - *Nonce reuse:* the step after a transaction often fails with `nonce has already been used`, then
     succeeds after a 5–10 s back-off. Likely cause: ethers v6 `JsonRpcProvider` caches identical RPC
     calls for 250 ms (`cacheTimeout`), so `eth_getTransactionCount(pending)` returns the previous nonce.
   - *Lost deposit confirmation:* `provider.waitForTransaction(txHash, 1, 120_000)` in
     `trace-api/src/incentive.js` sometimes waits the full 120 s for a deposit that was already mined
     (the retry then finds the deposit). With Anvil automine and no new blocks, a block mined before the
     listener subscribes is not seen. Because the worker is serial, this blocks **all** event processing
     for 2 minutes.

   Both are in the settlement code and were left unchanged here. Possible fixes: create the provider with
   `cacheTimeout: -1` (or use a `NonceManager`), and poll `getTransactionReceipt` instead of waiting for
   block events.
2. **Reads: every request loads the whole graph.** `loadAuthorizedGraph` (`dataRoutes.js`) runs
   `Data.find({})` on all nodes and filters them in memory for each `GET /api/data`, `/api/data/:id` and
   `/api/node-tree/:id`. The cost grows with the **total** number of nodes, not with the caller's
   part of the graph: 309 nodes already give p50 316 ms at 20 VUs, and core-api (one Node.js process)
   is CPU-bound. More data will slow every read linearly.
3. **Writes: serial worker and status polling.** With 20 concurrent producers the pipeline processed
   29.8 events/s end-to-end. Latency includes queue time behind the single worker and the 250 ms
   polling interval of `?wait=` (the minimum observed latency is 252 ms). Producers faster than this
   build up a queue (jobs are persisted in MongoDB, so nothing is lost).
4. **Health probes** are not a bottleneck. The p95 increase to about 20 ms is CPU contention with
   the 20 VUs on the same machine.

## Files

| File | Purpose |
|---|---|
| [seed.mjs](seed.mjs) | Deterministic synthetic dataset; `--apply` records the seed chains |
| [load-test.js](load-test.js) | k6 scenarios, thresholds, summary table and results file |
| [run.sh](run.sh) | `make perf`: seed, find the compose network, run k6 in Docker |
| `data/` | Generated dataset (not committed) |
| [results/](results/) | Committed baseline results |
