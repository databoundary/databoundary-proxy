// Smoke test for passive warmup. Replays a typical host startup
// (initialize → initialized notification → tools/list req → tools/list resp)
// and confirms warmup captures the tool inventory without injecting any
// JSON-RPC traffic of its own. Run with:
//   npx tsc -p bench/tsconfig.json && node bench/dist/bench/warmup_smoke.js

import { createWarmupState, noteRequest, noteResponse } from "../src/warmup.js";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`  ok: ${msg}`);
}

const state = createWarmupState();

// Host's tools/list request
const listReq = { jsonrpc: "2.0", id: 2, method: "tools/list" } as Record<string, unknown>;
noteRequest(state, listReq);
assert(state.pendingListIds.has(2), "tools/list request id tracked");

// Unrelated request should not be tracked
const otherReq = { jsonrpc: "2.0", id: 3, method: "ping" } as Record<string, unknown>;
noteRequest(state, otherReq);
assert(state.pendingListIds.size === 1, "non tools/list request ignored");

// Matching response carries tool inventory
const listResp = {
  jsonrpc: "2.0",
  id: 2,
  result: {
    tools: [
      { name: "read_text_file", description: "..." },
      { name: "list_directory", description: "..." },
      { name: "write_file" }, // missing fields should still parse name
    ],
  },
} as Record<string, unknown>;
const obs = noteResponse(state, listResp);
assert(obs !== null, "matching response produces observation");
assert(
  obs!.tools.length === 3 && obs!.tools[0] === "read_text_file",
  `tool inventory parsed: ${JSON.stringify(obs!.tools)}`,
);
assert(!state.pendingListIds.has(2), "pending id cleared after match");
assert(state.seenTools !== null && state.seenTools.length === 3, "seenTools cached");

// Unrelated response should be ignored
const otherResp = { jsonrpc: "2.0", id: 99, result: {} } as Record<string, unknown>;
assert(noteResponse(state, otherResp) === null, "unrelated response ignored");

// A second tools/list (host re-querying) is also fine
const reReq = { jsonrpc: "2.0", id: 7, method: "tools/list" } as Record<string, unknown>;
noteRequest(state, reReq);
const reResp = {
  jsonrpc: "2.0",
  id: 7,
  result: { tools: [{ name: "read_text_file" }] },
} as Record<string, unknown>;
const obs2 = noteResponse(state, reResp);
assert(obs2 !== null && obs2.tools.length === 1, "second tools/list observed");

console.log(`\nPASS — warmup is observe-only and parses tool inventory`);
