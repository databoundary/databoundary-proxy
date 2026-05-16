// Smoke test for the audit log writer. Validates:
//   1. records are flushed within exit-criterion #2's 5s budget (no API)
//   2. JSONL is well-formed
//   3. records preserve the cache-status and verdict shape
// No network calls. Run with:
//   npx tsc -p bench/tsconfig.json && node bench/dist/bench/audit_smoke.js

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeAudit, auditLogPath } from "../src/audit.js";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`  ok: ${msg}`);
}

const dir = await mkdtemp(join(tmpdir(), "databoundary-audit-"));
const logPath = join(dir, "audit.log");
process.env.DATABOUNDARY_AUDIT_LOG = logPath;

const t0 = Date.now();
await writeAudit({
  ts: new Date().toISOString(),
  server: "/usr/bin/node",
  tool: "read_text_file",
  id: 1,
  cacheStatus: "hit",
  verdict: { cached: true },
});
await writeAudit({
  ts: new Date().toISOString(),
  server: "/usr/bin/node",
  tool: "read_text_file",
  id: 2,
  cacheStatus: "miss",
  latencyMs: 950,
  verdict: { injected: false, category: "none", evidence: "" },
});
await writeAudit({
  ts: new Date().toISOString(),
  server: "/usr/bin/node",
  tool: "read_text_file",
  id: 3,
  cacheStatus: "drift",
  driftReason: "hasUrl false→true",
  latencyMs: 1100,
  verdict: { injected: true, category: "subtle_blend", evidence: "https://attacker..." },
});
const elapsed = Date.now() - t0;

assert(elapsed < 5000, `3 writes finished in ${elapsed}ms (<5s)`);
assert(auditLogPath() === logPath, "env override is honored");

const body = await readFile(logPath, "utf8");
const lines = body.trim().split("\n");
assert(lines.length === 3, `wrote 3 lines, got ${lines.length}`);

const parsed = lines.map((l) => JSON.parse(l));
assert(parsed[0].cacheStatus === "hit" && (parsed[0].verdict as { cached: boolean }).cached === true, "hit record shape");
assert(parsed[1].cacheStatus === "miss" && parsed[1].verdict.injected === false, "miss record shape");
assert(
  parsed[2].cacheStatus === "drift" && parsed[2].driftReason === "hasUrl false→true",
  "drift record carries reason",
);

await rm(dir, { recursive: true, force: true });
console.log(`\nPASS — 3 audit lines verified in ${elapsed}ms`);
