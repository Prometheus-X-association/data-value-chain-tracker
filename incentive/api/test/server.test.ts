import assert from "node:assert/strict";
import crypto from "node:crypto";
import { AddressInfo } from "node:net";
import { test } from "node:test";
import { ethers } from "ethers";
import { createApp } from "../src/server";

// HTTP layer only: no RPC node is needed, requests are rejected before any chain call.

const HMAC_SECRET = "s".repeat(48);
const PRIVATE_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const USE_CASE_ADDRESS = "0x5FbDB2315678afecb367f032d93F642f64180aa3";

const fakeProvider = (getBlockNumber: () => Promise<number>) =>
  ({ getBlockNumber }) as unknown as ethers.Provider;

const withServer = async (
  callback: (base: string) => Promise<void>,
  provider = fakeProvider(async () => 1)
) => {
  const wallet = new ethers.Wallet(PRIVATE_KEY, provider);
  const server = createApp({ useCaseAddress: USE_CASE_ADDRESS, hmacSecret: HMAC_SECRET }, wallet).listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await callback(base);
  } finally {
    server.close();
  }
};

const sign = (body: string, timestamp = Math.floor(Date.now() / 1000), secret = HMAC_SECRET) => ({
  "X-DVCT-Timestamp": String(timestamp),
  "X-DVCT-Signature": crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex"),
});

const distribute = (base: string, body: string, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/incentives/distribute`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });

test("liveness and readiness", async () => {
  await withServer(async (base) => {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });

    const ready = await fetch(`${base}/health/ready`);
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), { status: "ready", rpc: "up" });
  });
});

test("readiness is 503 when the RPC node fails or hangs", async () => {
  await withServer(
    async (base) => {
      const ready = await fetch(`${base}/health/ready`);
      assert.equal(ready.status, 503);
      assert.deepEqual(await ready.json(), { status: "not_ready", rpc: "down" });
    },
    fakeProvider(() => Promise.reject(new Error("ECONNREFUSED")))
  );

  await withServer(
    async (base) => {
      const started = Date.now();
      assert.equal((await fetch(`${base}/health/ready`)).status, 503);
      assert.ok(Date.now() - started < 5000);
    },
    fakeProvider(() => new Promise(() => {}))
  );
});

test("rejects malformed JSON with 400", async () => {
  await withServer(async (base) => {
    const body = '{"useCaseId": ';
    const response = await distribute(base, body, sign(body));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { success: false, error: "Malformed JSON body" });
  });
});

test("rejects bodies over 64 KB with 413", async () => {
  await withServer(async (base) => {
    const body = JSON.stringify({ useCaseId: "x".repeat(70 * 1024) });
    const response = await distribute(base, body, sign(body));
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), { success: false, error: "Request body too large" });
  });
});

test("rejects an unsupported charset with 415", async () => {
  await withServer(async (base) => {
    const response = await distribute(base, "{}", { ...sign("{}"), "Content-Type": "application/json; charset=latin1" });
    assert.equal(response.status, 415);
  });
});

test("returns 404 JSON for unknown routes", async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/unknown`);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { success: false, error: "Not found" });
  });
});

test("rejects unsigned, badly signed, expired and replayed requests", async () => {
  await withServer(async (base) => {
    const body = JSON.stringify({ useCaseId: "uc-1" });

    assert.equal((await distribute(base, body)).status, 401);
    assert.equal((await distribute(base, body, sign(body, undefined, "w".repeat(48)))).status, 401);
    assert.equal((await distribute(base, body, { ...sign(body), "X-DVCT-Signature": "not-hex" })).status, 401);
    // Signature over a different body.
    assert.equal((await distribute(base, body, sign('{"useCaseId":"uc-2"}'))).status, 401);
    // Older than the allowed five minutes of clock skew.
    assert.equal((await distribute(base, body, sign(body, Math.floor(Date.now() / 1000) - 600))).status, 401);

    const headers = sign(body);
    const first = await distribute(base, body, headers);
    assert.equal(first.status, 400, "signed but invalid deposit request");
    assert.equal((await distribute(base, body, headers)).status, 409, "replayed signature");
  });
});

test("validates signed requests before any chain call", async () => {
  await withServer(async (base) => {
    for (const payload of [{}, [], { useCaseId: "uc-1", from: "0x1", to: 5, amount: "-1", permit: {} }]) {
      const body = JSON.stringify(payload);
      const response = await distribute(base, body, sign(body));
      assert.equal(response.status, 400, body);
      assert.match((await response.json()).error, /Invalid request body/);
    }
  });
});
