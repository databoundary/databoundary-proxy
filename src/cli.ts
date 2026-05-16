#!/usr/bin/env node
import { wrap } from "./wrap.js";

const USAGE = `databoundary — MCP stdio safety proxy (stage 0: passthrough)

Usage:
  databoundary wrap -- <command> [args...]

Subcommands:
  wrap     Spawn the given MCP server and pipe stdio through the proxy.
           All JSON-RPC traffic is mirrored to stderr for inspection.
`;

function main(argv: string[]): void {
  const [, , subcommand, ...rest] = argv;

  if (!subcommand || subcommand === "-h" || subcommand === "--help") {
    process.stdout.write(USAGE);
    process.exit(subcommand ? 0 : 1);
  }

  if (subcommand !== "wrap") {
    process.stderr.write(`databoundary: unknown subcommand '${subcommand}'\n\n${USAGE}`);
    process.exit(2);
  }

  const sepIdx = rest.indexOf("--");
  if (sepIdx === -1 || sepIdx === rest.length - 1) {
    process.stderr.write(`databoundary wrap: expected '-- <command> [args...]'\n\n${USAGE}`);
    process.exit(2);
  }

  const childArgv = rest.slice(sepIdx + 1);
  const [command, ...args] = childArgv;
  if (!command) {
    process.stderr.write("databoundary wrap: missing child command after '--'\n");
    process.exit(2);
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    process.stderr.write(
      "databoundary wrap: ANTHROPIC_API_KEY is not set; judge cannot run\n",
    );
    process.exit(2);
  }

  wrap({ command, args });
}

main(process.argv);
