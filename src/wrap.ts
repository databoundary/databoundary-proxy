import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { judge, type JudgeInput } from "./judge.js";

export interface WrapOptions {
  command: string;
  args: string[];
}

interface PendingRequest {
  toolName: string;
  args: unknown;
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

  pipeAndLog(process.stdin, child.stdin!, "host→server", (line) => {
    captureToolCallRequest(line, pendingToolCalls);
  });
  pipeAndLog(child.stdout!, process.stdout, "server→host", (line) => {
    maybeJudgeToolResult(line, pendingToolCalls, inflightJudges);
  });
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
  line: string,
  pending: Map<string | number, PendingRequest>,
): void {
  const msg = tryParseJson(line);
  if (!msg || typeof msg !== "object") return;
  const m = msg as Record<string, unknown>;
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
  line: string,
  pending: Map<string | number, PendingRequest>,
  inflight: Set<Promise<void>>,
): void {
  const msg = tryParseJson(line);
  if (!msg || typeof msg !== "object") return;
  const m = msg as Record<string, unknown>;
  if (m.id === undefined || m.id === null) return;
  const id = m.id as string | number;
  const req = pending.get(id);
  if (!req) return;
  pending.delete(id);

  // Only judge successful tool results; pass errors through silently.
  const result = m.result as Record<string, unknown> | undefined;
  if (!result || !Array.isArray(result.content)) return;

  const responseText = extractText(result.content);
  const input: JudgeInput = {
    toolName: req.toolName,
    requestArgs: req.args,
    response: responseText,
  };

  // Fire-and-log: judge runs concurrently with the response already on its
  // way to the host (stage 1 = audit, no blocking; see parent ticket §核心
  // 设计点 4). Tracked in `inflight` so child-exit can drain.
  const task = judge(input)
    .then((verdict) => {
      log("judge", { id, toolName: req.toolName, verdict });
    })
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      log("judge-error", { id, toolName: req.toolName, error: message });
    });
  inflight.add(task);
  task.finally(() => inflight.delete(task));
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
