#!/usr/bin/env node
import { wrap } from "./wrap.js";
import {
  install,
  uninstall,
  type InstallReport,
  type UninstallReport,
} from "./install.js";

const USAGE = `databoundary — MCP stdio safety proxy

Usage:
  databoundary wrap -- <command> [args...]
  databoundary install [--dry-run]
  databoundary uninstall [--dry-run]

Subcommands:
  wrap       Spawn the given MCP server and pipe stdio through the proxy.
  install    Rewrite Claude Desktop config so every MCP server is wrapped.
             Original config is backed up under ~/.databoundary/backups/.
  uninstall  Restore the most recent backup (or structurally unwrap entries).
`;

function main(argv: string[]): void {
  const [, , subcommand, ...rest] = argv;

  if (!subcommand || subcommand === "-h" || subcommand === "--help") {
    process.stdout.write(USAGE);
    process.exit(subcommand ? 0 : 1);
  }

  switch (subcommand) {
    case "wrap":
      return runWrap(rest);
    case "install":
      return runInstall(rest);
    case "uninstall":
      return runUninstall(rest);
    default:
      process.stderr.write(`databoundary: unknown subcommand '${subcommand}'\n\n${USAGE}`);
      process.exit(2);
  }
}

function runWrap(rest: string[]): void {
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

function runInstall(rest: string[]): void {
  const dryRun = rest.includes("--dry-run");
  try {
    const reports = install({ dryRun });
    printInstallReports(reports);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}

function runUninstall(rest: string[]): void {
  const dryRun = rest.includes("--dry-run");
  try {
    const reports = uninstall({ dryRun });
    printUninstallReports(reports);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}

function printInstallReports(reports: InstallReport[]): void {
  for (const r of reports) {
    const tag = r.dryRun ? "[dry-run] " : "";
    process.stdout.write(`${tag}${r.target.label}: ${r.target.path}\n`);
    if (r.diff.wrapped.length === 0 && r.diff.skipped.length === 0) {
      process.stdout.write("  (no mcpServers entries)\n");
      continue;
    }
    if (r.diff.wrapped.length > 0) {
      process.stdout.write(`  wrap: ${r.diff.wrapped.join(", ")}\n`);
    }
    if (r.diff.skipped.length > 0) {
      process.stdout.write(`  skip (already wrapped): ${r.diff.skipped.join(", ")}\n`);
    }
    if (r.backupPath) {
      process.stdout.write(`  backup: ${r.backupPath}\n`);
    }
  }
}

function printUninstallReports(reports: UninstallReport[]): void {
  for (const r of reports) {
    const tag = r.dryRun ? "[dry-run] " : "";
    process.stdout.write(`${tag}${r.target.label}: ${r.target.path}\n`);
    if (r.restoredFrom) {
      process.stdout.write(`  restore from backup: ${r.restoredFrom}\n`);
    } else if (r.diff) {
      if (r.diff.wrapped.length > 0) {
        process.stdout.write(`  unwrap: ${r.diff.wrapped.join(", ")}\n`);
      }
      if (r.diff.skipped.length > 0) {
        process.stdout.write(`  skip (not wrapped): ${r.diff.skipped.join(", ")}\n`);
      }
      if (r.diff.wrapped.length === 0) {
        process.stdout.write("  (nothing to unwrap)\n");
      }
    }
  }
}

main(process.argv);
