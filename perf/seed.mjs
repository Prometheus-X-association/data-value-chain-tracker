#!/usr/bin/env node
// Synthetic, reproducible data for the load test. The same PERF_SEED always yields the same dataset.
//
//   node perf/seed.mjs           writes perf/data/dataset.json (organizations, value chains, event templates)
//   node perf/seed.mjs --apply   also records the seed value chains through the trace-api (idempotent)
//
// The value chains start at the organization the load test signs in with (first entry of
// config/dev-credentials.local.txt) so that its graph has a realistic size for the read scenario.
// Every other participant is a synthetic organization; settlement events use registered wallets.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputFile = path.join(repoRoot, "perf/data/dataset.json");

const SEED = Number(process.env.PERF_SEED || 42);
const SEED_CHAINS = Number(process.env.PERF_SEED_CHAINS || 100);
const SYNTHETIC_ORGS = Number(process.env.PERF_SYNTHETIC_ORGS || 25);
const LOAD_TEMPLATES = Number(process.env.PERF_LOAD_TEMPLATES || 200);

// mulberry32: small deterministic PRNG.
const createRandom = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const random = createRandom(SEED);
const randomInt = (min, max) => min + Math.floor(random() * (max - min + 1));
const pick = (list, count) => {
  const pool = [...list];
  return Array.from({ length: count }, () => pool.splice(randomInt(0, pool.length - 1), 1)[0]);
};
const pad = (value) => String(value).padStart(3, "0");

const readEnv = () => {
  const envFile = path.join(repoRoot, ".env");
  if (!fs.existsSync(envFile)) return {};
  return Object.fromEntries(
    fs
      .readFileSync(envFile, "utf8")
      .split("\n")
      .filter((line) => /^[A-Z0-9_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).replace(/^"|"$/g, "")]),
  );
};

const anchorOrganization = () => {
  const file = path.join(repoRoot, "config/dev-credentials.local.txt");
  const line = fs
    .readFileSync(file, "utf8")
    .split("\n")
    .find((entry) => entry.trim() && !entry.startsWith("#"));
  if (!line) throw new Error(`${file} has no login; run "make init"`);
  return line.split("\t")[2].trim();
};

const walletOrganizations = () =>
  JSON.parse(fs.readFileSync(path.join(repoRoot, "config/organizations.json"), "utf8"))
    .filter((organization) => organization.walletAddress)
    .map((organization) => organization.organizationId);

const traceEvent = ({ useCaseId, dataId, provider, consumer, participants, reachEndFlow = false }) => ({
  dvctId: `${dataId}:${provider.id}`,
  contractId: `contract-${useCaseId}`,
  useCaseContractTitle: `Synthetic use case ${useCaseId}`,
  dataId,
  dataProviderId: provider.id,
  dataConsumerId: consumer.id,
  factorCheck: true,
  reachEndFlow,
  providerUrl: "https://perf.dvct.example/data",
  currentParticipantId: provider.id,
  nextParticipantId: consumer.id,
  useCaseId,
  useCaseName: useCaseId,
  dataQualityCheck: "synthetic",
  participantShare: participants.map((participant) => ({
    participantId: participant.id,
    ...(participant.name ? { participantName: participant.name } : {}),
    numOfShare: randomInt(1, 9),
  })),
});

// A value chain: data flows provider -> consumer -> next consumer, one event per hop.
const valueChain = (useCaseId, first, others) => {
  const participants = [first, ...others];
  const dataId = `${useCaseId}/dataset`;
  return participants.slice(0, -1).map((provider, hop) =>
    traceEvent({ useCaseId, dataId, provider, consumer: participants[hop + 1], participants }),
  );
};

const buildDataset = () => {
  const anchor = { id: anchorOrganization() };
  const organizations = Array.from({ length: SYNTHETIC_ORGS }, (_, index) => ({
    id: `https://perf.dvct.example/participants/${pad(index + 1)}`,
    name: `Synthetic organization ${pad(index + 1)}`,
  }));

  const seedChains = Array.from({ length: SEED_CHAINS }, (_, index) =>
    valueChain(`perf-seed-${SEED}-${pad(index + 1)}`, anchor, pick(organizations, randomInt(1, 3))),
  );

  // Write-scenario templates involve synthetic organizations only, so the graph read by the
  // read scenario keeps its size; the load test makes every id unique per run and iteration.
  const loadTemplates = Array.from({ length: LOAD_TEMPLATES }, (_, index) => {
    const [provider, consumer, ...rest] = pick(organizations, randomInt(2, 4));
    const useCaseId = `perf-load-${SEED}-${pad(index + 1)}`;
    return traceEvent({
      useCaseId,
      dataId: `${useCaseId}/dataset`,
      provider,
      consumer,
      participants: [provider, consumer, ...rest],
    });
  });

  const wallets = walletOrganizations();
  if (wallets.length < 2) throw new Error("config/organizations.json needs two organizations with wallets");
  const settlementTemplate = traceEvent({
    useCaseId: `perf-settle-${SEED}`,
    dataId: `perf-settle-${SEED}/dataset`,
    provider: { id: wallets[0] },
    consumer: { id: wallets[1] },
    participants: [{ id: wallets[0] }, { id: wallets[1] }],
    reachEndFlow: true,
  });
  settlementTemplate.rewardPool = "1";

  return { seed: SEED, anchorOrganization: anchor.id, organizations, seedChains, loadTemplates, settlementTemplate };
};

const applySeedChains = async (dataset) => {
  const env = readEnv();
  const token = process.env.TRACE_API_TOKEN || env.TRACE_API_TOKEN;
  const baseUrl = (
    process.env.PERF_TRACE_API_URL || `http://localhost:${process.env.PUBLIC_PORT || env.PUBLIC_PORT || 3000}/trace-api`
  ).replace(/\/+$/, "");
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const events = dataset.seedChains.flat();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Paced below the gateway rate limit for /trace-api (10 requests/s); retried when limited anyway.
  const request = async (urlPath, init = {}) => {
    for (;;) {
      await sleep(120);
      const response = await fetch(`${baseUrl}${urlPath}`, { headers, ...init });
      if (response.status === 429) {
        await sleep(1000);
        continue;
      }
      if (!response.ok) throw new Error(`${urlPath}: ${response.status} ${await response.text()}`);
      return response.json();
    }
  };

  const jobIds = [];
  for (const event of events) {
    jobIds.push((await request("/api/run-script", { method: "POST", body: JSON.stringify(event) })).jobId);
  }

  for (const jobId of jobIds) {
    for (;;) {
      const job = await request(`/api/jobs/${jobId}`);
      if (job.status === "succeeded") break;
      if (job.status === "failed") throw new Error(`Seed job ${jobId} failed: ${JSON.stringify(job.error)}`);
      await sleep(500);
    }
  }
  console.log(`Recorded ${events.length} seed events (${dataset.seedChains.length} value chains) via ${baseUrl}`);
};

const dataset = buildDataset();
fs.mkdirSync(path.dirname(outputFile), { recursive: true });
fs.writeFileSync(outputFile, `${JSON.stringify(dataset, null, 2)}\n`);
console.log(
  `Wrote ${path.relative(repoRoot, outputFile)} (seed ${SEED}: ${dataset.seedChains.length} chains, ` +
    `${dataset.organizations.length} synthetic organizations, ${dataset.loadTemplates.length} load templates)`,
);

if (process.argv.includes("--apply")) {
  await applySeedChains(dataset);
}
