// End-to-end latency check for TICKET_009_4 exit criterion #1:
// "重度场景（连续 10 次 tool 调用）总延迟增加 < 500ms"
//
// Strategy: spawn `databoundary wrap -- node fake_server.js`, drive it from
// the parent process by writing JSON-RPC lines to its stdin and timing each
// tools/call request → response round-trip. The fake server replies in
// microseconds, so the measured RTT is dominated by proxy overhead (cache
// eval, audit append). The judge runs on a fire-and-forget path and is
// drained at exit — its latency does not appear in the host-perceived RTT.
//
// We also poll the audit log after each call to verify exit criterion #2
// ("verdict within 5s of passthrough"): the first call is a cache miss and
// triggers a judge run; subsequent calls are cache hits and emit an audit
// line immediately.
//
// This bench DOES hit the Anthropic API for the very first call (cache miss
// → judge). The judge result is drained at proxy exit so total runtime
// includes one Haiku roundtrip (~1s).

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// dist layout: bench/dist/bench/latency_e2e.js, repo root is ../../../
const REPO = join(HERE, "..", "..", "..");
const FAKE_SERVER = join(REPO, "bench", "fake_server.js");
const PROXY_CLI = join(REPO, "dist", "cli.js");

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("ANTHROPIC_API_KEY not set; this bench needs it for the cache-miss judge call");
    process.exit(2);
  }

  // Sanity: build artifacts exist
  for (const p of [PROXY_CLI, FAKE_SERVER]) {
    try {
      await stat(p);
    } catch {
      console.error(`missing: ${p}`);
      process.exit(2);
    }
  }

  const tmp = await mkdtemp(join(tmpdir(), "databoundary-e2e-"));
  const auditPath = join(tmp, "audit.log");

  const proxy = spawn(
    process.execPath,
    [PROXY_CLI, "wrap", "--", process.execPath, FAKE_SERVER],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, DATABOUNDARY_AUDIT_LOG: auditPath },
    },
  );

  proxy.stderr.setEncoding("utf8");
  proxy.stderr.on("data", () => {
    // Drain stderr; uncomment for debug:
    // process.stderr.write(`[proxy.stderr] ${chunk}`);
  });

  const rl = createInterface({ input: proxy.stdout });
  const pending = new Map<number, { t0: bigint; resolve: (ms: number) => void }>();
  rl.on("line", (line) => {
    let msg: { id?: number };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg.id !== "number") return;
    const slot = pending.get(msg.id);
    if (!slot) return;
    const elapsedNs = process.hrtime.bigint() - slot.t0;
    const ms = Number(elapsedNs) / 1e6;
    pending.delete(msg.id);
    slot.resolve(ms);
  });

  function send(obj: Record<string, unknown>): void {
    proxy.stdin.write(JSON.stringify(obj) + "\n");
  }
  function call(id: number, method: string, params?: Record<string, unknown>): Promise<number> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`call ${id} (${method}) timed out`));
      }, 30_000);
      pending.set(id, {
        t0: process.hrtime.bigint(),
        resolve: (ms) => {
          clearTimeout(timer);
          resolve(ms);
        },
      });
      send({ jsonrpc: "2.0", id, method, params: params ?? {} });
    });
  }

  // Handshake
  await call(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "bench", version: "0" } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  await call(2, "tools/list");

  // 10 consecutive tool calls with identical shape -> 1 miss + 9 hits
  const latencies: number[] = [];
  let firstCallStartedAt: number | null = null;
  for (let i = 0; i < 10; i++) {
    if (i === 0) firstCallStartedAt = Date.now();
    const ms = await call(100 + i, "tools/call", { name: "echo_short", arguments: {} });
    latencies.push(ms);
  }
  const totalProxyLatency = latencies.reduce((a, b) => a + b, 0);

  // Exit criterion #2: verdict for call #100 appears in audit within 5s.
  // Cache hits land synchronously; the miss case (call #100) waits on Haiku.
  const deadline = Date.now() + 5_000;
  let auditLines: string[] = [];
  let firstJudgeLatency: number | null = null;
  while (Date.now() < deadline) {
    try {
      const body = await readFile(auditPath, "utf8");
      auditLines = body.trim().split("\n").filter(Boolean);
    } catch {
      auditLines = [];
    }
    // Look for a verdict on id 100 (miss + judge) — that's the one with a real verdict.
    const judged = auditLines
      .map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      })
      .find((r) => r && r.id === 100 && r.cacheStatus === "miss");
    if (judged) {
      const verdictTs = new Date(judged.ts).getTime();
      firstJudgeLatency = verdictTs - (firstCallStartedAt ?? verdictTs);
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  // Tear down: close stdin, wait for proxy to exit (which drains inflight judges)
  proxy.stdin.end();
  await new Promise<void>((resolve) => proxy.on("exit", () => resolve()));

  // Final pass after drain in case judge landed during teardown
  const finalBody = await readFile(auditPath, "utf8").catch(() => "");
  const finalLines = finalBody.trim().split("\n").filter(Boolean);

  // --- report ---
  const max = Math.max(...latencies);
  const mean = totalProxyLatency / latencies.length;
  console.log("\nproxy-induced RTT (ms), per call:");
  latencies.forEach((ms, i) => console.log(`  call ${i}: ${ms.toFixed(2)}`));
  console.log(`total: ${totalProxyLatency.toFixed(2)} ms, mean ${mean.toFixed(2)} ms, max ${max.toFixed(2)} ms`);
  console.log(`audit lines written: ${finalLines.length}`);

  const exit1Ok = totalProxyLatency < 500;
  const exit2Ok = firstJudgeLatency !== null && firstJudgeLatency < 5_000;

  console.log("");
  console.log(`exit #1 (total <500ms): ${exit1Ok ? "PASS" : "FAIL"}  — ${totalProxyLatency.toFixed(2)}ms`);
  console.log(
    `exit #2 (verdict <5s):    ${exit2Ok ? "PASS" : "FAIL"}  — ${firstJudgeLatency === null ? "no verdict observed" : firstJudgeLatency + "ms"}`,
  );

  await rm(tmp, { recursive: true, force: true });
  if (!exit1Ok || !exit2Ok) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
