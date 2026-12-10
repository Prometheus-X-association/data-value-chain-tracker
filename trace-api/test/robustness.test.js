import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server.js";

// Malformed input, error responses and health probes of the HTTP layer (in-memory job store).

const TOKEN = "t".repeat(40);

const registryFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "trace-api-")), "organizations.json");
fs.writeFileSync(
  registryFile,
  JSON.stringify([{ organizationId: "org-a", walletAddress: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" }]),
);

const validPayload = (overrides = {}) => ({
  dvctId: "123",
  contractId: "contract-1",
  useCaseContractTitle: "Title",
  dataId: "data-1",
  dataProviderId: "http://localhost:3335/",
  dataConsumerId: "http://localhost:3339/",
  factorCheck: true,
  reachEndFlow: false,
  providerUrl: "TBD",
  currentParticipantId: "org-a",
  nextParticipantId: "org-b",
  useCaseId: "usecase-1",
  useCaseName: "Use case 1",
  dataQualityCheck: "TBD",
  participantShare: [{ participantId: "org-a", numOfShare: 1 }],
  ...overrides,
});

const createMemoryStore = () => {
  const jobs = new Map();
  return {
    jobs,
    async enqueue({ payload, idempotencyKey, plan }) {
      const job = { _id: `job-${jobs.size + 1}`, idempotencyKey, status: "queued", step: "trace", payload, result: { plan } };
      jobs.set(job._id, job);
      return { job, created: true };
    },
    get: async (id) => jobs.get(id) || null,
  };
};

const withServer = async (callback, { store = createMemoryStore(), readiness } = {}) => {
  const config = { apiToken: TOKEN, organizationsFile: registryFile, defaultRewardPool: "1000", maxRewardPool: 5000 };
  const server = createApp({ config, store, worker: { wake() {} }, readiness }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await callback({ base, store });
  } finally {
    server.close();
  }
};

const postRaw = (base, body, headers = {}) =>
  fetch(`${base}/api/run-script`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, ...headers },
    body,
  });

test("liveness needs no credentials", async () => {
  await withServer(async ({ base }) => {
    const response = await fetch(`${base}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
  });
});

test("readiness follows MongoDB and reports the RPC node", async () => {
  await withServer(
    async ({ base }) => {
      const response = await fetch(`${base}/health/ready`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { status: "ready", mongo: "up", rpc: "down" });
    },
    { readiness: { mongo: async () => true, rpc: async () => false } },
  );

  await withServer(
    async ({ base }) => {
      const response = await fetch(`${base}/health/ready`);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { status: "not_ready", mongo: "down", rpc: "up" });
    },
    {
      readiness: {
        mongo: async () => {
          throw new Error("connection refused");
        },
        rpc: async () => true,
      },
    },
  );
});

test("readiness times out a hanging probe", async () => {
  await withServer(
    async ({ base }) => {
      const started = Date.now();
      const response = await fetch(`${base}/health/ready`);
      assert.equal(response.status, 503);
      assert.ok(Date.now() - started < 5000);
    },
    { readiness: { mongo: () => new Promise(() => {}) } },
  );
});

test("rejects broken JSON with 400", async () => {
  await withServer(async ({ base, store }) => {
    const response = await postRaw(base, '{"dvctId": "1", "participantShare": [');
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "Malformed JSON body" });
    assert.equal(store.jobs.size, 0);
  });
});

test("rejects bodies over 256 KB with 413", async () => {
  await withServer(async ({ base, store }) => {
    const response = await postRaw(base, JSON.stringify(validPayload({ dataQualityCheck: "x".repeat(300 * 1024) })));
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), { error: "Request body too large" });
    assert.equal(store.jobs.size, 0);
  });
});

test("rejects missing required fields with 400", async () => {
  await withServer(async ({ base, store }) => {
    for (const field of ["dvctId", "dataId", "participantShare", "reachEndFlow"]) {
      const payload = validPayload();
      delete payload[field];
      const response = await postRaw(base, JSON.stringify(payload));
      assert.equal(response.status, 400, field);
      assert.match((await response.json()).error, new RegExp(field));
    }
    assert.equal(store.jobs.size, 0);
  });
});

test("rejects wrong field types with 400", async () => {
  await withServer(async ({ base, store }) => {
    const cases = [
      { dvctId: 123 },
      { dataId: ["data-1"] },
      { reachEndFlow: "maybe" },
      { participantShare: "org-a" },
      { participantShare: [{ participantId: "org-a", numOfShare: "lots" }] },
      { participantShare: [] },
    ];
    for (const overrides of cases) {
      const response = await postRaw(base, JSON.stringify(validPayload(overrides)));
      assert.equal(response.status, 400, JSON.stringify(overrides));
    }
    assert.equal(store.jobs.size, 0);
  });
});

test("rejects non-object bodies, wrong content types and empty bodies with 4xx", async () => {
  await withServer(async ({ base, store }) => {
    assert.equal((await postRaw(base, "[1,2]")).status, 400);
    assert.equal((await postRaw(base, '"text"')).status, 400);
    assert.equal((await postRaw(base, "dvctId=1", { "Content-Type": "text/plain" })).status, 400);
    assert.equal((await postRaw(base, undefined)).status, 400);
    assert.equal((await postRaw(base, "{}", { "Content-Type": "application/json; charset=latin1" })).status, 415);
    assert.equal(store.jobs.size, 0);
  });
});

test("returns 404 JSON for unknown routes", async () => {
  await withServer(async ({ base }) => {
    const response = await fetch(`${base}/api/unknown`);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "Not found" });
  });
});

test("returns 500 without internal details when the store fails", async () => {
  const store = {
    enqueue: async () => {
      throw new Error("MongoServerError at /app/src/jobs.js:35");
    },
    get: async () => null,
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    await withServer(
      async ({ base }) => {
        const response = await postRaw(base, JSON.stringify(validPayload()));
        assert.equal(response.status, 500);
        const text = await response.text();
        assert.deepEqual(JSON.parse(text), { error: "Internal server error" });
        assert.doesNotMatch(text, /MongoServerError|jobs\.js/);
      },
      { store },
    );
  } finally {
    console.error = originalError;
  }
});
