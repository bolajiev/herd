import { join } from "node:path";
import { connect, type Client } from "virtax";
import type { Config } from "./config.ts";
import { HerdDb } from "./db.ts";
import { HerdEngine, type EngineOptions } from "./engine.ts";
import { errorMessage } from "./errors.ts";
import { HerdHttpServer } from "./http.ts";
import { createLogger, type Logger } from "./logger.ts";
import type { SimulatedVirtax } from "./simulate.ts";

export interface StartHerdOptions {
  logger?: Logger;
  /** A prepared client (tests, embedding). When given, simulated mode is not started. */
  client?: Client;
  simulatedRootDir?: string;
  engineOptions?: Partial<Omit<EngineOptions, "client" | "db" | "logger">>;
  /** Start the background ticker. Defaults to true. */
  scheduler?: boolean;
  /** Run startup reconciliation before listening. Defaults to true. */
  reconcile?: boolean;
  /** Create a bootstrap tenant when the database has none. Defaults to true. */
  bootstrap?: boolean;
}

export interface HerdApp {
  config: Config;
  logger: Logger;
  db: HerdDb;
  client: Client;
  engine: HerdEngine;
  http: HerdHttpServer;
  url: string;
  host: string;
  port: number;
  simulated: boolean;
  bootstrap?: { tenant_id: string; name: string; api_key: string; created: boolean };
  close(): Promise<void>;
}

/**
 * Wire the pieces together: database, Virtax client, engine, HTTP server and lifecycle ticker. Used by the CLI
 * entrypoint, the demo runner and integration tests, so what tests exercise is what ships.
 */
export async function startHerd(config: Config, options: StartHerdOptions = {}): Promise<HerdApp> {
  const logger = options.logger ?? createLogger({ level: config.logLevel, format: config.logFormat });
  const db = new HerdDb(join(config.dataDir, "herd.db"));
  let sim: SimulatedVirtax | undefined;
  let client: Client | undefined;
  let simulated = false;
  try {
    if (options.client !== undefined) {
      client = options.client;
    } else if (config.simulate) {
      // Imported lazily so real mode never loads `virtax/testing` or the simulation runner at all.
      const { startSimulatedVirtax } = await import("./simulate.ts");
      sim = await startSimulatedVirtax({ ...(options.simulatedRootDir === undefined ? {} : { rootDir: options.simulatedRootDir }) });
      client = sim.client;
      simulated = true;
    } else {
      if (config.virtaxApi === undefined) {
        throw new Error("VIRTAX_API is not set. Point it at your Virtax API (https://api.example.com or a control node's name), or set HERD_SIMULATE=1 for the local simulator.");
      }
      client = await connect({
        endpoint: config.virtaxApi,
        ...(config.virtaxApiKey === undefined ? {} : { apiKey: config.virtaxApiKey }),
      });
    }

    const engine = new HerdEngine({
      client,
      db,
      logger,
      ...(options.engineOptions ?? {}),
    });

    let bootstrap: HerdApp["bootstrap"];
    if (options.bootstrap !== false && db.countTenants() === 0) {
      const created = engine.bootstrapTenant(config.defaultTenantName, config.defaultApiKey);
      bootstrap = { tenant_id: created.tenant.id, name: created.tenant.name, api_key: created.api_key, created: created.created };
    }

    const http = new HerdHttpServer({
      engine,
      ...(config.adminKey === undefined ? {} : { adminKey: config.adminKey }),
      consoleDir: config.consoleDir,
      logger,
      requestTimeoutMs: config.requestTimeoutMs,
    });

    if (options.reconcile !== false) {
      try {
        const report = await engine.reconcile(true);
        logger.info("reconciled cluster and database", {
          orphan_machines: report.orphan_machines,
          orphan_networks: report.orphan_networks,
          failed_sandboxes: report.failed_sandboxes,
          retired_warm: report.retired_warm,
          warm_created: report.warm_created,
          errors: report.errors.length,
          ms: report.duration_ms,
        });
      } catch (error) {
        logger.warn("startup reconciliation failed; API will report not ready and retry", { error: errorMessage(error) });
      }
    }

    const bound = await http.listen(config.host, config.port);
    if (options.scheduler !== false) engine.startScheduler(config.tickMs);

    let closed = false;
    return {
      config,
      logger,
      db,
      client,
      engine,
      http,
      url: bound.url,
      host: bound.host,
      port: bound.port,
      simulated,
      ...(bootstrap === undefined ? {} : { bootstrap }),
      close: async () => {
        if (closed) return;
        closed = true;
        engine.stopScheduler();
        await http.close().catch(() => {});
        await client!.close().catch(() => {});
        if (sim !== undefined) await sim.close().catch(() => {});
        db.close();
      },
    };
  } catch (error) {
    if (client !== undefined) await client.close().catch(() => {});
    if (sim !== undefined) await sim.close().catch(() => {});
    db.close();
    throw error;
  }
}
