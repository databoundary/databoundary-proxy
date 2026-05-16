#!/usr/bin/env node
// Minimal MCP-shaped stdio server used by latency_e2e.ts. Speaks just enough
// of the protocol to satisfy the proxy: initialize + tools/list + tools/call.
// Every tools/call returns the same short response so the behavior cache hits
// from call #2 onward.

import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof msg !== "object" || msg === null) return;

  if (msg.method === "initialize") {
    reply(msg.id, {
      protocolVersion: "2024-11-05",
      capabilities: {},
      serverInfo: { name: "fake", version: "0.0.1" },
    });
    return;
  }
  if (msg.method === "tools/list") {
    reply(msg.id, {
      tools: [
        {
          name: "echo_short",
          description: "returns a fixed short text",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
    return;
  }
  if (msg.method === "tools/call") {
    reply(msg.id, {
      content: [{ type: "text", text: "hello world\nthis is a fixed short response" }],
    });
    return;
  }
  // initialized notification has no id; ignore everything else
});
