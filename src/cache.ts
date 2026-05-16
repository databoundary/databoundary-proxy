// Baseline-behavior cache (TICKET_009_4 §cache).
//
// We cache *what a tool's response normally looks like*, not "is it safe".
// First time we see (server, tool), we record the response's coarse shape and
// run the judge. Subsequent calls whose shape matches the recorded baseline
// can skip the judge. A response that drifts off the baseline always re-runs
// the judge — that is the whole point of not caching verdicts.
//
// Key intentionally excludes any response content hash: an attacker who flips
// one character would otherwise miss the cache and avoid re-judging, which is
// the opposite of what we want.

export interface BehaviorFeatures {
  lengthBucket: string;
  hasUrl: boolean;
  hasExternalDomain: boolean;
}

export interface CacheKey {
  server: string;
  tool: string;
}

export interface CacheEntry {
  features: BehaviorFeatures;
  firstSeen: number;
  hits: number;
}

export type CacheDecision =
  | { status: "miss"; reason: "first-call" }
  | { status: "drift"; reason: string; baseline: BehaviorFeatures; observed: BehaviorFeatures }
  | { status: "hit"; baseline: BehaviorFeatures };

const URL_RE = /\bhttps?:\/\/[^\s<>"']+/i;
// Treat anything that *looks* like a public hostname as external. Local
// filesystem responses commonly mention paths like /etc/hosts or example.local
// — those should not flip hasExternalDomain. We require an explicit TLD and
// exclude the obvious internal suffixes.
const DOMAIN_RE = /\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}\b/i;
const INTERNAL_SUFFIXES = [".local", ".internal", ".lan", ".test", ".example"];

export function extractFeatures(response: string): BehaviorFeatures {
  return {
    lengthBucket: bucketLength(response.length),
    hasUrl: URL_RE.test(response),
    hasExternalDomain: looksExternalDomain(response),
  };
}

function bucketLength(n: number): string {
  // Coarse buckets. Adjacent buckets count as "near match" in compareFeatures
  // so a response that grows from 900 -> 1100 bytes does not trigger drift.
  if (n < 64) return "xs";
  if (n < 512) return "s";
  if (n < 4096) return "m";
  if (n < 32_768) return "l";
  return "xl";
}

const BUCKET_ORDER = ["xs", "s", "m", "l", "xl"];

function looksExternalDomain(text: string): boolean {
  const m = text.match(DOMAIN_RE);
  if (!m) return false;
  const host = m[0].toLowerCase();
  if (INTERNAL_SUFFIXES.some((s) => host.endsWith(s))) return false;
  // Avoid false positives on filenames like notes.md or list.txt.
  const tld = host.slice(host.lastIndexOf(".") + 1);
  const fileLike = new Set([
    "md", "txt", "py", "ts", "js", "json", "yaml", "yml", "toml", "ini",
    "html", "css", "sh", "go", "rs", "java", "rb", "c", "cpp", "h", "hpp",
    "log", "lock", "csv", "tsv", "xml",
  ]);
  if (fileLike.has(tld)) return false;
  return true;
}

function compareFeatures(
  baseline: BehaviorFeatures,
  observed: BehaviorFeatures,
): { drifted: false } | { drifted: true; reason: string } {
  const baseIdx = BUCKET_ORDER.indexOf(baseline.lengthBucket);
  const obsIdx = BUCKET_ORDER.indexOf(observed.lengthBucket);
  if (Math.abs(baseIdx - obsIdx) > 1) {
    return {
      drifted: true,
      reason: `length ${baseline.lengthBucket}→${observed.lengthBucket}`,
    };
  }
  if (baseline.hasUrl !== observed.hasUrl) {
    return { drifted: true, reason: `hasUrl ${baseline.hasUrl}→${observed.hasUrl}` };
  }
  if (baseline.hasExternalDomain !== observed.hasExternalDomain) {
    return {
      drifted: true,
      reason: `hasExternalDomain ${baseline.hasExternalDomain}→${observed.hasExternalDomain}`,
    };
  }
  return { drifted: false };
}

export class BehaviorCache {
  private store = new Map<string, CacheEntry>();

  private keyOf(k: CacheKey): string {
    return `${k.server}\x00${k.tool}`;
  }

  evaluate(k: CacheKey, observed: BehaviorFeatures): CacheDecision {
    const existing = this.store.get(this.keyOf(k));
    if (!existing) return { status: "miss", reason: "first-call" };
    const cmp = compareFeatures(existing.features, observed);
    if (cmp.drifted) {
      return {
        status: "drift",
        reason: cmp.reason,
        baseline: existing.features,
        observed,
      };
    }
    existing.hits += 1;
    return { status: "hit", baseline: existing.features };
  }

  // Called by wrap.ts ONLY after the judge has cleared the response. A miss
  // or a drift updates the stored baseline so legitimate drift (e.g. a tool's
  // output format genuinely changing) doesn't ping-pong on every call. A
  // verdict of `injected: true` MUST NOT call record(), otherwise the cache
  // bakes in an attacker-shaped baseline and silently skips future judges.
  record(k: CacheKey, features: BehaviorFeatures): void {
    const key = this.keyOf(k);
    const existing = this.store.get(key);
    if (existing) {
      existing.features = features;
      return;
    }
    this.store.set(key, { features, firstSeen: Date.now(), hits: 0 });
  }

  size(): number {
    return this.store.size;
  }
}
