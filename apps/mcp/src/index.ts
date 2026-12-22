#!/usr/bin/env bun
import { runBroker } from "./broker.ts";
import { runProxy } from "./proxy.ts";
import { readConfig } from "./runtime.ts";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const config = readConfig(args);
  if (args.includes("--broker")) await runBroker(config);
  else await runProxy(config, args);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(
      `[enarro-mcp] ${error instanceof Error ? error.message : "Startup failed. Check the MCP configuration and restart."}`,
    );
    process.exitCode = 1;
  }
}
