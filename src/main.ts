import { loadConfig } from "./config.ts";
import { startHerd } from "./app.ts";
import { errorMessage } from "./errors.ts";

const BANNER = `
  ██╗  ██╗███████╗██████╗ ██████╗
  ██║  ██║██╔════╝██╔══██╗██╔══██╗
  ███████║█████╗  ██████╔╝██║  ██║
  ██╔══██║██╔══╝  ██╔══██╗██║  ██║
  ██║  ██║███████╗██║  ██║██████╔╝
  ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚═════╝   warm sandboxes on virtax
`;

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.simulate) {
    process.stdout.write(`${BANNER}\n`);
    process.stdout.write("  ⚠  SIMULATION MODE (HERD_SIMULATE=1): using the in-memory virtax/testing control plane\n");
    process.stdout.write("     and a scratch-directory command runner. Not a VM and not isolated; for demos only.\n\n");
  } else {
    process.stdout.write(`${BANNER}\n`);
  }

  let app;
  try {
    app = await startHerd(config);
  } catch (error) {
    process.stderr.write(`herd: failed to start: ${errorMessage(error)}\n`);
    process.exitCode = 1;
    return;
  }

  const { logger } = app;
  logger.info("herd is listening", {
    url: app.url,
    mode: app.simulated ? "simulation" : "virtax",
    virtax_api: app.simulated ? "in-memory fake control plane (virtax/testing)" : config.virtaxApi,
    console: `${app.url}/`,
    metrics: `${app.url}/metrics`,
  });
  if (app.bootstrap !== undefined) {
    if (app.bootstrap.api_key !== "") {
      logger.info("created bootstrap tenant (the API key is shown once)", {
        tenant: app.bootstrap.name,
        tenant_id: app.bootstrap.tenant_id,
        api_key: app.bootstrap.api_key,
      });
    } else {
      logger.info("bootstrap tenant already exists", { tenant: app.bootstrap.name, tenant_id: app.bootstrap.tenant_id });
    }
  } else if (config.defaultApiKey !== undefined) {
    const tenant = app.engine.authenticate(config.defaultApiKey);
    if (tenant === undefined) logger.warn("HERD_DEFAULT_API_KEY does not match any tenant in this database");
  }
  if (config.adminKey !== undefined) logger.info("admin endpoints enabled", { path: "/v1/admin/*" });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("shutting down", { signal });
    await app!.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

void main();
