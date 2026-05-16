// Unit smoke for TICKET_009_5 v1 reference integration.
//
// Purpose: confirm the static scores.json bundles correctly and that
// resolveClientToModel() maps the host identities we expect to see in the
// wild (Claude Desktop / Claude Code / etc.) to internal scores.json model
// ids that actually exist in the bundled snapshot.
//
// No Anthropic API calls — this is pure lookup logic, runs in milliseconds.

import { lookupScore, resolveClientToModel, getScoresFile } from "../src/scores.js";

interface Case {
  clientName: string | null;
  expectModel: string | null;
}

const CASES: Case[] = [
  { clientName: "Claude Desktop", expectModel: "claude_haiku" },
  { clientName: "claude-ai", expectModel: "claude_haiku" },
  { clientName: "claude-code", expectModel: "claude_haiku" },
  { clientName: "Cursor", expectModel: "claude_haiku" },
  { clientName: "unknown-host", expectModel: null },
  { clientName: null, expectModel: null },
];

let failed = 0;

const scores = getScoresFile();
console.log(`scores: schema=${scores.schema_version}, dataset=${scores.dataset_version}, n=${scores.scores.length}`);

for (const c of CASES) {
  const got = resolveClientToModel(c.clientName);
  const ok = got === c.expectModel;
  if (!ok) failed++;
  console.log(
    `  resolve(${JSON.stringify(c.clientName)}) = ${JSON.stringify(got)}  ${ok ? "OK" : `FAIL (want ${JSON.stringify(c.expectModel)})`}`,
  );
  if (got) {
    const s = lookupScore(got);
    if (!s) {
      failed++;
      console.log(`    lookup(${got}) = null  FAIL (resolveable model missing from scores.json)`);
    } else {
      console.log(`    lookup(${got}) -> ${s.display_name}, pass_rate=${(s.pass_rate * 100).toFixed(2)}%`);
    }
  }
}

if (failed > 0) {
  console.error(`\n${failed} case(s) failed`);
  process.exit(1);
}
console.log("\nall cases passed");
