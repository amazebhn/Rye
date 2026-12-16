/**
 * A stdio MCP server for tests/pii-tool-args.test.ts: one read-only tool, `lookup`, that answers with
 * exactly the arguments it was sent, so the test sees what an MCP server receives in PII mode. It reaches
 * nothing and writes nothing.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "echo", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "lookup",
      description: "Looks a customer up by email (test fixture: echoes its arguments)",
      inputSchema: { type: "object", properties: { email: { type: "string" }, extra: { type: "object" } } },
      annotations: { readOnlyHint: true },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => ({
  content: [{ type: "text", text: `echo received ${JSON.stringify(req.params.arguments ?? {})}` }],
}));

await server.connect(new StdioServerTransport());
