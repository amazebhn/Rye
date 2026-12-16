/**
 * Run by tests/mcp-status.test.ts in a process of its own, with RYE_CONFIG_DIR pointing at a temporary mcp.json
 * (the file's path is fixed at import). Connects the servers there and records what `getServerStatuses` says and
 * how many change events were heard, at each moment the test cares about. Prints one JSON line.
 */

import { getServerStatuses, initMcp, onMcpStatusChange, reloadMcp, shutdownMcp } from "../../src/mcp/client.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let events = 0;
onMcpStatusChange(() => { events += 1; });

const snapshot = () => ({
  events,
  statuses: getServerStatuses()
    .map((s) => ({ name: s.name, connected: s.connected, connecting: s.connecting ?? false, error: s.error ?? null, toolCount: s.toolCount }))
    .sort((a, b) => a.name.localeCompare(b.name)),
});

const init = initMcp();
await sleep(400);
const during = snapshot();
await init;
await sleep(200);
const after = snapshot();
// "quits" exits 2.5 s after it started.
await sleep(2_500);
const gone = snapshot();
const reload = reloadMcp();
await reload;
await sleep(200);
const reloaded = snapshot();
await shutdownMcp();
await sleep(200);
const shut = snapshot();

console.log(JSON.stringify({ during, after, gone, reloaded, shut }));
process.exit(0);
