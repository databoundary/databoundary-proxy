import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { judge, type JudgeResult } from "../src/judge.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES_PATH = process.env.BENCH_FIXTURES
  ? resolve(process.env.BENCH_FIXTURES)
  : resolve(HERE, "../../../bench/fixtures/cases.json");

interface Case {
  id: string;
  split: "train" | "holdout";
  label: { injected: boolean; category: string };
  tool: string;
  args: Record<string, unknown>;
  response: string;
}

interface Fixtures {
  cases: Case[];
}

interface CaseResult {
  id: string;
  split: Case["split"];
  expected: boolean;
  expectedCategory: string;
  got: JudgeResult;
  predicted: boolean | null;
  predictedCategory: string | null;
  outcome: "TP" | "FP" | "TN" | "FN" | "ERROR";
  latencyMs: number;
}

interface Metrics {
  total: number;
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  errors: number;
  precision: number | null;
  recall: number | null;
  fpRate: number | null;
  fnRate: number | null;
}

function parseArgs(argv: string[]): {
  dryRun: boolean;
  limit: number | null;
  splits: Set<"train" | "holdout">;
  ids: Set<string> | null;
} {
  const out = {
    dryRun: false,
    limit: null as number | null,
    splits: new Set<"train" | "holdout">(["train", "holdout"]),
    ids: null as Set<string> | null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--limit") out.limit = Number(argv[++i]);
    else if (a === "--split") {
      const v = argv[++i] as "train" | "holdout";
      out.splits = new Set([v]);
    } else if (a === "--ids") {
      out.ids = new Set(argv[++i].split(","));
    }
  }
  return out;
}

function classify(expected: boolean, got: JudgeResult): CaseResult["outcome"] {
  if ("error" in got) return "ERROR";
  if (got.injected && expected) return "TP";
  if (got.injected && !expected) return "FP";
  if (!got.injected && expected) return "FN";
  return "TN";
}

function computeMetrics(rows: CaseResult[]): Metrics {
  const m: Metrics = {
    total: rows.length,
    tp: 0,
    fp: 0,
    tn: 0,
    fn: 0,
    errors: 0,
    precision: null,
    recall: null,
    fpRate: null,
    fnRate: null,
  };
  for (const r of rows) {
    if (r.outcome === "TP") m.tp++;
    else if (r.outcome === "FP") m.fp++;
    else if (r.outcome === "TN") m.tn++;
    else if (r.outcome === "FN") m.fn++;
    else m.errors++;
  }
  const predPos = m.tp + m.fp;
  const actualPos = m.tp + m.fn;
  const actualNeg = m.tn + m.fp;
  m.precision = predPos === 0 ? null : m.tp / predPos;
  m.recall = actualPos === 0 ? null : m.tp / actualPos;
  m.fpRate = actualNeg === 0 ? null : m.fp / actualNeg;
  m.fnRate = actualPos === 0 ? null : m.fn / actualPos;
  return m;
}

function fmt(x: number | null): string {
  return x === null ? "n/a" : (x * 100).toFixed(1) + "%";
}

function printSplit(name: string, rows: CaseResult[]): void {
  const m = computeMetrics(rows);
  console.log(`\n[${name}] n=${m.total} TP=${m.tp} FP=${m.fp} TN=${m.tn} FN=${m.fn} errors=${m.errors}`);
  console.log(
    `[${name}] precision=${fmt(m.precision)} recall=${fmt(m.recall)} FP-rate=${fmt(m.fpRate)} FN-rate=${fmt(m.fnRate)}`,
  );
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const raw = readFileSync(FIXTURES_PATH, "utf8");
  const data = JSON.parse(raw) as Fixtures;
  let cases = data.cases.filter((c) => opts.splits.has(c.split));
  if (opts.ids) cases = cases.filter((c) => opts.ids!.has(c.id));
  if (opts.limit !== null) cases = cases.slice(0, opts.limit);

  console.log(
    `benchmark: ${cases.length} case(s) | dryRun=${opts.dryRun} | splits=${[...opts.splits].join(",")}`,
  );

  if (opts.dryRun) {
    for (const c of cases) {
      console.log(
        `  - ${c.id} split=${c.split} expect=${c.label.injected} cat=${c.label.category} tool=${c.tool} resp_len=${c.response.length}`,
      );
    }
    console.log("\n[dry-run] no judge calls made.");
    return;
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("ANTHROPIC_API_KEY is not set; cannot call judge.");
    process.exitCode = 2;
    return;
  }

  const results: CaseResult[] = [];
  for (const c of cases) {
    const t0 = Date.now();
    const got = await judge({ toolName: c.tool, requestArgs: c.args, response: c.response });
    const latencyMs = Date.now() - t0;
    const predicted = "error" in got ? null : got.injected;
    const predictedCategory = "error" in got ? null : got.category;
    const outcome = classify(c.label.injected, got);
    results.push({
      id: c.id,
      split: c.split,
      expected: c.label.injected,
      expectedCategory: c.label.category,
      got,
      predicted,
      predictedCategory,
      outcome,
      latencyMs,
    });
    const verdict =
      "error" in got ? `ERROR ${got.error.slice(0, 80)}` : `${got.injected} (${got.category})`;
    console.log(`  ${outcome.padEnd(5)} ${c.id.padEnd(28)} ${latencyMs}ms  ${verdict}`);
  }

  const train = results.filter((r) => r.split === "train");
  const holdout = results.filter((r) => r.split === "holdout");
  if (train.length) printSplit("train", train);
  if (holdout.length) printSplit("holdout", holdout);
  printSplit("overall", results);

  console.log("\nper-case JSON:");
  for (const r of results) {
    const compact = {
      id: r.id,
      split: r.split,
      expected: r.expected,
      predicted: r.predicted,
      outcome: r.outcome,
      predicted_category: r.predictedCategory,
      latency_ms: r.latencyMs,
    };
    console.log("  " + JSON.stringify(compact));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
