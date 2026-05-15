import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export interface WrapOptions {
  command: string;
  args: string[];
}

export function wrap(opts: WrapOptions): void {
  const { command, args } = opts;

  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: process.env,
  });

  child.on("error", (err) => {
    process.stderr.write(`[databoundary] failed to spawn '${command}': ${err.message}\n`);
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    log("child-exit", { code, signal });
    process.exit(code ?? (signal ? 1 : 0));
  });

  pipeAndLog(process.stdin, child.stdin!, "host→server");
  pipeAndLog(child.stdout!, process.stdout, "server→host");
}

function pipeAndLog(
  src: NodeJS.ReadableStream,
  dst: NodeJS.WritableStream,
  direction: string,
): void {
  // JSON-RPC over stdio uses one JSON object per line (LSP-style framing is
  // not used by stdio MCP servers — they emit newline-delimited JSON).
  const rl = createInterface({ input: src });
  rl.on("line", (line) => {
    log(direction, line);
    dst.write(line + "\n");
  });
  rl.on("close", () => {
    dst.end();
  });
}

function log(tag: string, payload: unknown): void {
  const ts = new Date().toISOString();
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  process.stderr.write(`[databoundary ${ts}] ${tag} ${body}\n`);
}
