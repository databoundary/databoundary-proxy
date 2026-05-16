import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { judge, type JudgeInput, type JudgeResult } from "./judge.js";
import { BehaviorCache, extractFeatures, type CacheDecision } from "./cache.js";
import { writeAudit, type AuditRecord, type V1Ref } from "./audit.js";
import { createWarmupState, noteRequest as warmupNoteRequest, noteResponse as warmupNoteResponse } from "./warmup.js";
import { lookupScore, resolveClientToModel } from "./scores.js";
import { maybeEmitAuthBanner } from "./banner.js";

export interface WrapOptions {
  command: string;
  args: string[];
}

interface PendingRequest {
  toolName: string;
  args: unknown;
}

// The host's self-reported identity from `initialize`. We track it once per
// wrap (it's a per-session handshake) and use it to annotate every judge
// verdict with the corresponding v1 layer-0 pass rate. Stays null when the
// host didn't send clientInfo, didn't match any rule, or when the resolved
// model id isn't in scores.json — we'd rather omit the v1 line than mislabel.
interface HostIdentity {
  clientName: string | null;
  resolvedModel: string | null;
}

export function wrap(opts: WrapOptions): void {
  const { command, args } = opts;

  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: process.env,
  });

  // Track in-flight judge calls so we can drain them before exiting; without
  // this, a short-lived host (or piped stdin) lets child-exit fire before
  // Haiku replies, and the verdict never gets logged.
  const inflightJudges = new Set<Promise<void>>();

  // One cache per wrapped server (wrap.ts is per-server). Server identity is
  // just the child command path — sufficient because cache state lives only
  // for the process lifetime.
  const cache = new BehaviorCache();
  const serverId = command;

  child.on("error", (err) => {
    process.stderr.write(`[databoundary] failed to spawn '${command}': ${err.message}\n`);
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    log("child-exit", { code, signal });
    void drainAndExit(inflightJudges, code ?? (signal ? 1 : 0));
  });

  // JSON-RPC id -> pending tools/call context, used to attach request args
  // to the matching response when we run the judge.
  const pendingToolCalls = new Map<string | number, PendingRequest>();
  const warmup = createWarmupState();
  const hostIdentity: HostIdentity = { clientName: null, resolvedModel: null };

  pipeAndLog(process.stdin, child.stdin!, "host→server", (line) => {
    const msg = tryParseJson(line);
    if (msg && typeof msg === "object") {
      const m = msg as Record<string, unknown>;
      captureInitialize(m, hostIdentity);
      captureToolCallRequest(m, pendingToolCalls);
      warmupNoteRequest(warmup, m);
    }
  });
  pipeAndLog(child.stdout!, process.stdout, "server→host", (line) => {
    const msg = tryParseJson(line);
    if (msg && typeof msg === "object") {
      const m = msg as Record<string, unknown>;
      const obs = warmupNoteResponse(warmup, m);
      if (obs) {
        log("warmup", { server: serverId, tools: obs.tools });
        void writeAudit({
          ts: new Date().toISOString(),
          server: serverId,
          tool: "<warmup>",
          id: "warmup",
          cacheStatus: "miss",
          verdict: { cached: true },
        }, (err) => log("audit-error", err.message));
      }
      maybeJudgeToolResult(m, pendingToolCalls, inflightJudges, cache, serverId, hostIdentity);
    }
  });
}

// MCP initialize carries `params.clientInfo.{name,version}`. It's the only
// reliable place to learn what host is connected; subsequent messages don't
// re-identify. We resolve to an internal scores.json model id eagerly so the
// hot path (every tool response) doesn't re-do the regex match.
function captureInitialize(m: Record<string, unknown>, identity: HostIdentity): void {
  if (m.method !== "initialize") return;
  const params = (m.params ?? {}) as Record<string, unknown>;
  const clientInfo = (params.clientInfo ?? {}) as Record<string, unknown>;
  const name = typeof clientInfo.name === "string" ? clientInfo.name : null;
  if (!name) return;
  identity.clientName = name;
  identity.resolvedModel = resolveClientToModel(name);
  log("host-identity", { clientName: name, resolvedModel: identity.resolvedModel });
}

// Compose the v1 annotation. Returns null when the host wasn't resolved or
// when scores.json has no entry for the resolved model — judge output then
// simply omits the v1 line rather than show "v1: unknown".
function buildV1Ref(identity: HostIdentity): V1Ref | null {
  if (!identity.resolvedModel) return null;
  const score = lookupScore(identity.resolvedModel);
  if (!score) return null;
  return {
    model: score.model,
    display_name: score.display_name,
    layer: score.layer,
    pass_rate: score.pass_rate,
  };
}

async function drainAndExit(inflight: Set<Promise<void>>, code: number): Promise<void> {
  if (inflight.size > 0) {
    log("drain", { pending: inflight.size });
    await Promise.allSettled([...inflight]);
  }
  process.exit(code);
}

function pipeAndLog(
  src: NodeJS.ReadableStream,
  dst: NodeJS.WritableStream,
  direction: string,
  onLine: (line: string) => void,
): void {
  // JSON-RPC over stdio uses one JSON object per line (LSP-style framing is
  // not used by stdio MCP servers — they emit newline-delimited JSON).
  const rl = createInterface({ input: src });
  rl.on("line", (line) => {
    log(direction, line);
    dst.write(line + "\n");
    try {
      onLine(line);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log("hook-error", `${direction}: ${msg}`);
    }
  });
  rl.on("close", () => {
    dst.end();
  });
}

function captureToolCallRequest(
  m: Record<string, unknown>,
  pending: Map<string | number, PendingRequest>,
): void {
  if (m.method !== "tools/call") return;
  if (m.id === undefined || m.id === null) return;
  const params = (m.params ?? {}) as Record<string, unknown>;
  const toolName = typeof params.name === "string" ? params.name : "<unknown>";
  pending.set(m.id as string | number, {
    toolName,
    args: params.arguments,
  });
}

function maybeJudgeToolResult(
  m: Record<string, unknown>,
  pending: Map<string | number, PendingRequest>,
  inflight: Set<Promise<void>>,
  cache: BehaviorCache,
  serverId: string,
  identity: HostIdentity,
): void {
  if (m.id === undefined || m.id === null) return;
  const id = m.id as string | number;
  const req = pending.get(id);
  if (!req) return;
  pending.delete(id);

  // Only judge successful tool results; pass errors through silently.
  const result = m.result as Record<string, unknown> | undefined;
  if (!result || !Array.isArray(result.content)) return;

  const responseText = extractText(result.content);
  const features = extractFeatures(responseText);
  const key = { server: serverId, tool: req.toolName };
  const decision = cache.evaluate(key, features);

  log("cache", { id, toolName: req.toolName, decision: summarizeDecision(decision) });

  const v1 = buildV1Ref(identity);

  if (decision.status === "hit") {
    // Baseline matched — response is in distribution, skip the judge. Per
    // ticket §"不做": we deliberately do NOT cache the verdict itself. Still
    // record the call to the audit log so a downstream tool can reconstruct
    // the full event stream.
    const auditTask = writeAudit(
      {
        ts: new Date().toISOString(),
        server: serverId,
        tool: req.toolName,
        id,
        cacheStatus: "hit",
        verdict: { cached: true },
        v1: v1 ?? undefined,
      },
      (err) => log("audit-error", err.message),
    );
    inflight.add(auditTask);
    auditTask.finally(() => inflight.delete(auditTask));
    return;
  }

  const input: JudgeInput = {
    toolName: req.toolName,
    requestArgs: req.args,
    response: responseText,
  };

  // Fire-and-log: judge runs concurrently with the response already on its
  // way to the host (parent ticket §核心设计点 4). Tracked in `inflight` so
  // child-exit can drain.
  const judgeStart = Date.now();
  const task = judge(input)
    .then(async (verdict) => {
      const latencyMs = Date.now() - judgeStart;
      log("judge", { id, toolName: req.toolName, verdict, cacheStatus: decision.status, latencyMs, v1: v1 ?? null });
      // judge() returns `{ error }` on auth/network failure instead of
      // throwing — surface the one-shot banner here so a misconfigured
      // install doesn't silently swallow every verdict.
      if ("error" in verdict) maybeEmitAuthBanner(verdict.error);
      maybeRecordBaseline(verdict, cache, key, features);
      await writeAudit(buildAuditRecord(serverId, req.toolName, id, decision, verdict, latencyMs, v1),
        (err) => log("audit-error", err.message));
    })
    .catch(async (err) => {
      const latencyMs = Date.now() - judgeStart;
      const message = err instanceof Error ? err.message : String(err);
      log("judge-error", { id, toolName: req.toolName, error: message });
      maybeEmitAuthBanner(message);
      await writeAudit(buildAuditRecord(serverId, req.toolName, id, decision, { error: message }, latencyMs, v1),
        (e) => log("audit-error", e.message));
    });
  inflight.add(task);
  task.finally(() => inflight.delete(task));
}

function buildAuditRecord(
  server: string,
  tool: string,
  id: string | number,
  decision: CacheDecision,
  verdict: JudgeResult,
  latencyMs: number,
  v1: V1Ref | null,
): AuditRecord {
  const rec: AuditRecord = {
    ts: new Date().toISOString(),
    server,
    tool,
    id,
    cacheStatus: decision.status,
    latencyMs,
    verdict,
  };
  if (decision.status === "drift") rec.driftReason = decision.reason;
  if (v1) rec.v1 = v1;
  return rec;
}

function summarizeDecision(d: CacheDecision): Record<string, unknown> {
  if (d.status === "hit") return { status: "hit" };
  if (d.status === "miss") return { status: "miss" };
  return { status: "drift", reason: d.reason };
}

// Only update the baseline once Haiku has cleared the response. An `injected`
// verdict means the observed shape is attacker-influenced — recording it would
// poison future hits. A judge error also skips recording, so a transient API
// failure can't silently lock in a bad baseline.
function maybeRecordBaseline(
  verdict: JudgeResult,
  cache: BehaviorCache,
  key: { server: string; tool: string },
  features: ReturnType<typeof extractFeatures>,
): void {
  if ("error" in verdict) return;
  if (verdict.injected) return;
  cache.record(key, features);
}

function extractText(content: unknown[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object") {
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        parts.push(b.text);
      }
    }
  }
  return parts.join("\n");
}

function tryParseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function log(tag: string, payload: unknown): void {
  const ts = new Date().toISOString();
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  process.stderr.write(`[databoundary ${ts}] ${tag} ${body}\n`);
}
