#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { errorMessage } from "./errors.js";
import { createServer } from "./server.js";

async function main(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  // stdout is the MCP channel; logs go to stderr only.
  console.error("ride-markets-mcp ready (stdio)");
}

main().catch((e: unknown) => {
  console.error(errorMessage(e));
  process.exit(1);
});
