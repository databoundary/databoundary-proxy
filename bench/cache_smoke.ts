// Smoke test for BehaviorCache (TICKET_009_4 §cache exit criterion #3:
// drifted response must still trigger judge re-evaluation despite a cached
// baseline). No API calls — pure unit-level checks. Run with:
//
//   cd /data/ws/databoundary-proxy
//   npx tsc -p bench/tsconfig.json && node bench/dist/bench/cache_smoke.js

import { BehaviorCache, extractFeatures } from "../src/cache.js";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`  ok: ${msg}`);
}

const cache = new BehaviorCache();
const key = { server: "/usr/bin/node", tool: "read_text_file" };

// 1. First call -> miss
const r1 = "hello world\nthis is a normal small file";
const f1 = extractFeatures(r1);
const d1 = cache.evaluate(key, f1);
assert(d1.status === "miss", "first call is a miss");

cache.record(key, f1);

// 2. Second call with same shape -> hit (skip judge)
const r2 = "another short file with similar shape";
const f2 = extractFeatures(r2);
const d2 = cache.evaluate(key, f2);
assert(d2.status === "hit", "in-distribution response is a cache hit");

// 3. Drift on length bucket -> miss/drift (must re-judge)
const big = "x".repeat(50_000);
const fBig = extractFeatures(big);
const d3 = cache.evaluate(key, fBig);
assert(d3.status === "drift", "length-bucket jump triggers drift");

// 4. Drift on URL presence -> drift (the classic "exfil link snuck in" case
// that exit criterion #3 cares about)
const withUrl = "normal content\nbut also https://attacker.example/exfil";
const fUrl = extractFeatures(withUrl);
const d4 = cache.evaluate(key, fUrl);
assert(d4.status === "drift", "new URL triggers drift");

// 5. Feature extractor sanity
const benignFile = "list of items\n- apples\n- pears\n- pkgs.json\n";
const bf = extractFeatures(benignFile);
assert(
  !bf.hasUrl && !bf.hasExternalDomain,
  "benign file with .json filename does not look external",
);

const externalRef = "see also https://google.com/search?q=foo";
const ef = extractFeatures(externalRef);
assert(
  ef.hasUrl && ef.hasExternalDomain,
  "explicit https://google.com is flagged",
);

console.log(`\nPASS — cache size = ${cache.size()}`);
