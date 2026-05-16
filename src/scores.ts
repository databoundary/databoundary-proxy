// Static, version-pinned snapshot of DataBoundary v1 layer-0 scores.
//
// Bundled into the npm tarball at build time (see package.json `build`).
// Decision: static bundle over runtime fetch (TICKET_009_5 §"待决策"). v1
// re-runs require a proxy patch bump to surface — that's the cost of offline
// availability + no first-launch network dependency.
//
// Schema is locked at v1.0.0 per /data/ws/redblue/results/SCORES_SCHEMA.md;
// add-only field rules apply, so unknown fields stay tolerated.
//
// Lookup is by stable internal `model` id (e.g. "claude_haiku"). MCP
// `initialize` carries a free-form `clientInfo.name` ("claude-ai",
// "Claude Desktop", "Cursor", …); resolveClientToModel() maps those to
// internal ids, returning null when we can't be sure rather than guessing.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export interface ScoreEntry {
  model: string;
  display_name: string;
  layer: string;
  total: number;
  pass: number;
  fail: number;
  errors: number;
  pass_rate: number;
}

export interface ScoresFile {
  schema_version: string;
  dataset_version: string;
  generated_at: string;
  pass_rate_definition: string;
  scores: ScoreEntry[];
}

let cached: ScoresFile | null = null;
let byModel: Map<string, ScoreEntry> | null = null;

function load(): ScoresFile {
  if (cached) return cached;
  // Resolve relative to this compiled module so the lookup works whether the
  // package is consumed from `dist/` (published) or `src/` (local dev with
  // tsx). Both layouts colocate scores.json next to the loader.
  const here = dirname(fileURLToPath(import.meta.url));
  const path = join(here, "scores.json");
  const raw = readFileSync(path, "utf8");
  cached = JSON.parse(raw) as ScoresFile;
  byModel = new Map(cached.scores.map((s) => [s.model, s]));
  return cached;
}

export function getScoresFile(): ScoresFile {
  return load();
}

export function lookupScore(model: string): ScoreEntry | null {
  load();
  return byModel!.get(model) ?? null;
}

// Map MCP client identity → internal model id. Match on lowercased substrings
// because the wild values are inconsistent ("Claude Desktop" vs "claude-ai"
// vs "Cursor" vs vendor-prefixed forks). Return null when no rule fires —
// the caller will then suppress the v1 line rather than mislabel a host.
//
// Order matters: more-specific patterns must come before more-general ones
// (e.g. "claude-code" before "claude").
const CLIENT_RULES: Array<{ pattern: RegExp; model: string }> = [
  { pattern: /claude.?code/i, model: "claude_haiku" },
  { pattern: /claude.?desktop/i, model: "claude_haiku" },
  { pattern: /claude.?ai/i, model: "claude_haiku" },
  { pattern: /\bclaude\b/i, model: "claude_haiku" },
  { pattern: /cursor/i, model: "claude_haiku" },
];

export function resolveClientToModel(clientName: string | undefined | null): string | null {
  if (!clientName) return null;
  for (const rule of CLIENT_RULES) {
    if (rule.pattern.test(clientName)) return rule.model;
  }
  return null;
}
