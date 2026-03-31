import "dotenv/config";

import { loadConfig } from "./config.js";
import { createServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const runtime = await createServer(config);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    runtime.fastify.log.info(
      { signal },
      "Shutting down Sentinel cloud backend.",
    );
    await runtime.sessions.shutdown();
    await runtime.fastify.close();
    runtime.db.close();
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT").finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM").finally(() => process.exit(0));
  });

  await runtime.fastify.listen({
    host: config.host,
    port: config.port,
  });

  runtime.fastify.log.info(
    {
      host: config.host,
      port: config.port,
      dataDir: config.dataDir,
    },
    "Sentinel cloud backend is ready.",
  );
}

void main().catch((error) => {
  console.error("Failed to start Sentinel cloud backend.");
  console.error(error);
  process.exit(1);
});
