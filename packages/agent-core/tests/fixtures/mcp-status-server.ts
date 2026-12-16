/**
 * A stdio MCP server for tests/mcp-status.test.ts: one tool, `ping`. `MCP_STATUS_DELAY_MS` holds off answering
 * (a slow start), `MCP_STATUS_EXIT_MS` exits that long after starting (a server that goes away). Reaches nothing.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const delay = Number(process.env.MCP_STATUS_DELAY_MS ?? 0);
const exitAfter = Number(process.env.MCP_STATUS_EXIT_MS ?? 0);

if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));

const server = new Server({ name: "status", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "ping", description: "Answers pong", inputSchema: { type: "object", properties: {} } }],
}));
server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: "pong" }] }));
await server.connect(new StdioServerTransport());

if (exitAfter > 0) setTimeout(() => process.exit(0), exitAfter);
