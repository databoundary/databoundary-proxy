// Persistent audit log (TICKET_009_4 §async). One JSONL record per tool
// call, written from the same fire-and-forget path that runs the judge so
// that response passthrough is never blocked on disk I/O. Exit criterion #2:
// the verdict must land in the log within 5s of passthrough.
//
// Path resolution:
//   $DATABOUNDARY_AUDIT_LOG  → exact file path override
//   else                     → ~/.databoundary/audit.log

import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// Optional pointer to the DataBoundary v1 layer-0 score for the host model
// detected at MCP initialize time. Present only when we resolved the host's
// clientInfo.name to a known scores.json entry. Downstream UIs can render
// "this host runs <display_name>, v1 PASS <pass_rate>" without re-deriving it.
export interface V1Ref {
  model: string;
  display_name: string;
  layer: string;
  pass_rate: number;
}

export interface AuditRecord {
  ts: string;
  server: string;
  tool: string;
  id: string | number;
  cacheStatus: "hit" | "miss" | "drift";
  driftReason?: string;
  latencyMs?: number;
  verdict?:
    | { injected: boolean; category: string; evidence: string }
    | { error: string }
    | { cached: true };
  v1?: V1Ref;
}

let resolvedPath: string | null = null;
let initPromise: Promise<void> | null = null;

function resolvePath(): string {
  if (resolvedPath) return resolvedPath;
  const override = process.env.DATABOUNDARY_AUDIT_LOG;
  resolvedPath = override && override.length > 0
    ? override
    : join(homedir(), ".databoundary", "audit.log");
  return resolvedPath;
}

async function ensureDir(): Promise<void> {
  if (!initPromise) {
    initPromise = mkdir(dirname(resolvePath()), { recursive: true }).then(() => undefined);
  }
  return initPromise;
}

// Best-effort append. Surfaces errors via the onError callback (typically a
// stderr log line) but does not throw, so a missing disk or permission glitch
// cannot crash the proxy mid-stream.
export async function writeAudit(
  rec: AuditRecord,
  onError?: (err: Error) => void,
): Promise<void> {
  try {
    await ensureDir();
    await appendFile(resolvePath(), JSON.stringify(rec) + "\n", "utf8");
  } catch (err) {
    if (onError) onError(err instanceof Error ? err : new Error(String(err)));
  }
}

export function auditLogPath(): string {
  return resolvePath();
}
