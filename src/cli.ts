#!/usr/bin/env node
import { createInterface } from "node:readline";
import { wrap } from "./wrap.js";
import {
  install,
  uninstall,
  type InstallReport,
  type UninstallReport,
} from "./install.js";
import { runDoctor, formatReport, severityExitCode } from "./doctor.js";

const USAGE = `databoundary — MCP stdio safety proxy

Usage:
  databoundary wrap -- <command> [args...]
  databoundary install [--dry-run] [--no-create] [--no-inject-key]
                       [--key-from-env=VAR] [--bin-path=/abs/path/to/node]
  databoundary uninstall [--dry-run]
  databoundary doctor

Subcommands:
  wrap       Spawn the given MCP server and pipe stdio through the proxy.
  install    Rewrite Claude Desktop config so every MCP server is wrapped.
             By default, ANTHROPIC_API_KEY from your current shell is written
             into each wrapped entry's env block (industry-standard for MCP
             servers — Claude Desktop GUI does not inherit your shell env).
             A missing config file is silently created so Claude Desktop sees
             a wrapped layout on first launch. Original config is backed up
             under ~/.databoundary/backups/.
  uninstall  Restore the most recent backup (or structurally unwrap entries).
  doctor     Self-check: shell env, CLI path, wrapped servers, audit log.
             Exit code 0 = green, 1 = warnings, 2 = hard failure.

install flags:
  --dry-run         Show what would change without writing.
  --no-create       If the config file does not exist, skip it (old behavior).
  --no-inject-key   Do not write any API key into wrapped env blocks.
  --key-from-env=V  Pull the key from \$V instead of \$ANTHROPIC_API_KEY.
  --bin-path=PATH   Override the node binary path written into entries.
`;

async function main(argv: string[]): Promise<void> {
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
    case "doctor":
      return runDoctorCmd();
    default:
      process.stderr.write(`databoundary: unknown subcommand '${subcommand}'\n\n${USAGE}`);
      process.exit(2);
  }
}

function runDoctorCmd(): void {
  const report = runDoctor();
  process.stdout.write(formatReport(report));
  process.exit(severityExitCode(report.severity));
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

async function runInstall(rest: string[]): Promise<void> {
  const dryRun = rest.includes("--dry-run");
  const noCreate = rest.includes("--no-create");
  const noInjectKey = rest.includes("--no-inject-key");
  const keyFromEnv = findFlagValue(rest, "--key-from-env") ?? "ANTHROPIC_API_KEY";
  const binPath = findFlagValue(rest, "--bin-path");

  let injectEnv: Record<string, string> | undefined;
  if (!noInjectKey) {
    const key = await resolveApiKey(keyFromEnv, { interactive: !dryRun && process.stdin.isTTY === true });
    if (key) {
      // We always write into `ANTHROPIC_API_KEY` regardless of source var —
      // that's the name the judge reads in wrap.ts, and config consumers
      // shouldn't have to know about the user's local var naming.
      injectEnv = { ANTHROPIC_API_KEY: key };
    } else {
      process.stderr.write(
        `databoundary install: ${keyFromEnv} not set; wrapped servers will run without a judge key. ` +
          "Re-run after `export ANTHROPIC_API_KEY=…`, or pass --no-inject-key to silence this.\n",
      );
    }
  }

  try {
    const reports = install({ dryRun, noCreate, injectEnv, binPath });
    printInstallReports(reports);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}

function findFlagValue(args: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const inline = args.find((a) => a.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const idx = args.indexOf(name);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function resolveApiKey(envVar: string, opts: { interactive: boolean }): Promise<string | null> {
  const existing = process.env[envVar];
  if (existing && existing.trim() !== "") return existing.trim();
  if (!opts.interactive) return null;
  // No masking with bare readline; ticket §"提示库选型" accepts this trade-off
  // to avoid adding a prompt-library dep. We hint at the limitation so users
  // don't expect a password field.
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.question(
        `Paste your ${envVar} (input will be visible; press Enter to skip): `,
        resolve,
      );
    });
    const trimmed = answer.trim();
    return trimmed === "" ? null : trimmed;
  } finally {
    rl.close();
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
    if (r.skippedHostMissing) {
      process.stdout.write(
        "  skip: parent directory not found — Claude Desktop appears to be uninstalled or never launched.\n",
      );
      continue;
    }
    if (r.skippedMissing) {
      process.stdout.write("  skip: config file not found (--no-create)\n");
      continue;
    }
    if (r.created) {
      process.stdout.write("  created: empty config seeded (no servers to wrap yet)\n");
      continue;
    }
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
    if (r.injectedKeys.length > 0) {
      process.stdout.write(`  inject env: ${r.injectedKeys.join(", ")}\n`);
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

main(process.argv).catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
