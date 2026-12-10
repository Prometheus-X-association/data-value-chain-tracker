import express from "express";
import { ethers } from "ethers";
import { createIncentiveRouter } from "./routes/IncentiveRoutes";
import { RawBodyRequest } from "./middleware/hmacAuth";

export interface ApiConfig {
  port: number;
  privateKey: string;
  useCaseAddress: string;
  tokenAddress: string;
  rpcUrl: string;
  hmacSecret: string;
}

const READINESS_TIMEOUT_MS = 2000;

// Resolves to true when the RPC node answers eth_blockNumber within the timeout.
async function isRpcReady(provider: ethers.Provider | null): Promise<boolean> {
  if (!provider) return false;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      provider.getBlockNumber(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("RPC timeout")), READINESS_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function createApp(config: Pick<ApiConfig, "useCaseAddress" | "hmacSecret">, wallet: ethers.Wallet) {
  const app = express();
  app.disable("x-powered-by");

  app.get("/health", (_req, res) => {
    res.set("Cache-Control", "no-store").json({ status: "ok" });
  });

  // Readiness: deposits can be relayed only while the RPC node answers.
  app.get("/health/ready", async (_req, res) => {
    const ready = await isRpcReady(wallet.provider);
    res
      .set("Cache-Control", "no-store")
      .status(ready ? 200 : 503)
      .json({ status: ready ? "ready" : "not_ready", rpc: ready ? "up" : "down" });
  });

  // Keep the exact request bytes: the HMAC signature covers the raw body.
  app.use(
    express.json({
      limit: "64kb",
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = Buffer.from(buf);
      },
    })
  );

  app.use("/api/incentives", createIncentiveRouter(wallet, config.useCaseAddress, config.hmacSecret));

  app.use((_req: express.Request, res: express.Response) => {
    res.status(404).json({ success: false, error: "Not found" });
  });

  app.use(
    (
      err: Error & { type?: string; status?: number; expose?: boolean },
      _req: express.Request,
      res: express.Response,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      _next: express.NextFunction
    ) => {
      if (err.type === "entity.parse.failed") {
        res.status(400).json({ success: false, error: "Malformed JSON body" });
        return;
      }
      if (err.type === "entity.too.large") {
        res.status(413).json({ success: false, error: "Request body too large" });
        return;
      }
      // Other client errors of the body parser (e.g. 415 unsupported charset or encoding).
      if (err.expose && err.status && err.status >= 400 && err.status < 500) {
        res.status(err.status).json({ success: false, error: err.message });
        return;
      }
      console.error(err.stack);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  );

  return app;
}

export async function startServer(config: ApiConfig) {
  if (!config.hmacSecret || config.hmacSecret.length < 32) {
    throw new Error("INCENTIVE_API_HMAC_SECRET must be set to at least 32 characters");
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(config.privateKey || "")) {
    throw new Error("PRIVATE_KEY must be a 32-byte hex private key");
  }

  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const wallet = new ethers.Wallet(config.privateKey, provider);

  const server = createApp(config, wallet).listen(config.port, () => {
    console.log(`Incentive API running on port ${config.port}, relayer ${wallet.address}`);
  });

  // As PID 1 in the container, node ignores SIGTERM unless it is handled ("docker stop" would wait 10s).
  const shutdown = () => {
    provider.destroy();
    server.close(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  return server;
}
