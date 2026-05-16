import { homedir, platform } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readdirSync } from "node:fs";

// The CLI bin name that gets written into wrapped server entries. Must match
// the `bin` field in package.json — if that ever moves, this moves with it.
export const WRAPPER_BIN = "databoundary";
export const WRAPPER_MARKER = "wrap";

export interface McpServerEntry {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  // MCP config files in the wild carry a handful of other keys (cwd, type,
  // etc.). We preserve them verbatim via a passthrough rather than enumerate.
  [extra: string]: unknown;
}

export interface ClaudeConfig {
  mcpServers?: Record<string, McpServerEntry>;
  [extra: string]: unknown;
}

export interface ConfigTarget {
  /** Human label for log output, e.g. "Claude Desktop". */
  label: string;
  /** Absolute path to the JSON config file. */
  path: string;
}

/**
 * Return all known Claude config locations that actually exist on disk.
 * We don't try to invent paths — non-existent ones are filtered out so
 * `install` can clearly report "no config found" instead of writing into
 * a directory the host has never created.
 */
export function findConfigs(): ConfigTarget[] {
  const home = homedir();
  const candidates: ConfigTarget[] = [];

  switch (platform()) {
    case "darwin":
      candidates.push({
        label: "Claude Desktop",
        path: join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
      });
      break;
    case "win32": {
      const appdata = process.env.APPDATA ?? join(home, "AppData", "Roaming");
      candidates.push({
        label: "Claude Desktop",
        path: join(appdata, "Claude", "claude_desktop_config.json"),
      });
      break;
    }
    default:
      // Linux + anything else: follow XDG conventions.
      candidates.push({
        label: "Claude Desktop",
        path: join(home, ".config", "Claude", "claude_desktop_config.json"),
      });
  }

  return candidates.filter((c) => existsSync(c.path));
}

export function backupDir(): string {
  return join(homedir(), ".databoundary", "backups");
}

function ensureBackupDir(): string {
  const dir = backupDir();
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Already-wrapped entries shouldn't be double-wrapped. */
export function isWrapped(entry: McpServerEntry): boolean {
  return entry.command === WRAPPER_BIN && (entry.args?.[0] === WRAPPER_MARKER);
}

/**
 * Build a new entry that delegates to the proxy. The original command and
 * args land after `--`, mirroring the manual `databoundary wrap -- <cmd>`
 * invocation users would otherwise write by hand.
 *
 * env is preserved on the wrapper because the child server inherits process
 * env via wrap.ts; any vars the host injected (API keys, paths) need to flow
 * through unchanged.
 */
export function wrapEntry(entry: McpServerEntry): McpServerEntry {
  if (isWrapped(entry)) return entry;
  const wrappedArgs = ["wrap", "--", entry.command, ...(entry.args ?? [])];
  const next: McpServerEntry = { ...entry, command: WRAPPER_BIN, args: wrappedArgs };
  return next;
}

export function unwrapEntry(entry: McpServerEntry): McpServerEntry {
  if (!isWrapped(entry)) return entry;
  const args = entry.args ?? [];
  // args layout is ["wrap", "--", origCmd, ...origArgs]
  const sepIdx = args.indexOf("--");
  if (sepIdx === -1 || sepIdx === args.length - 1) return entry;
  const [origCmd, ...origArgs] = args.slice(sepIdx + 1);
  const next: McpServerEntry = { ...entry, command: origCmd, args: origArgs };
  return next;
}

export interface TransformDiff {
  wrapped: string[];
  skipped: string[];
}

export function transformConfig(cfg: ClaudeConfig, mode: "wrap" | "unwrap"): { cfg: ClaudeConfig; diff: TransformDiff } {
  const servers = cfg.mcpServers ?? {};
  const next: Record<string, McpServerEntry> = {};
  const diff: TransformDiff = { wrapped: [], skipped: [] };

  for (const [name, entry] of Object.entries(servers)) {
    if (mode === "wrap") {
      if (isWrapped(entry)) {
        diff.skipped.push(name);
        next[name] = entry;
      } else {
        diff.wrapped.push(name);
        next[name] = wrapEntry(entry);
      }
    } else {
      if (!isWrapped(entry)) {
        diff.skipped.push(name);
        next[name] = entry;
      } else {
        diff.wrapped.push(name);
        next[name] = unwrapEntry(entry);
      }
    }
  }

  return { cfg: { ...cfg, mcpServers: next }, diff };
}

export function readConfig(path: string): ClaudeConfig {
  const raw = readFileSync(path, "utf8");
  return JSON.parse(raw) as ClaudeConfig;
}

export function writeBackup(path: string, raw: string): string {
  const dir = ensureBackupDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = path.split(/[\\/]/).pop() ?? "config.json";
  const dest = join(dir, `${base}.${stamp}.bak`);
  writeFileSync(dest, raw, "utf8");
  return dest;
}

export function writeConfig(path: string, cfg: ClaudeConfig): void {
  // Preserve trailing newline + 2-space indent: matches how Claude Desktop
  // writes the file itself, which keeps the diff minimal when users inspect.
  writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}

/** Return the newest backup for a given source path, or null. */
export function findLatestBackup(sourcePath: string): string | null {
  const dir = backupDir();
  if (!existsSync(dir)) return null;
  const base = sourcePath.split(/[\\/]/).pop() ?? "";
  const entries = readdirSync(dir)
    .filter((f) => f.startsWith(`${base}.`) && f.endsWith(".bak"))
    .sort(); // ISO timestamps sort lexicographically
  if (entries.length === 0) return null;
  return join(dir, entries[entries.length - 1]);
}

export interface InstallReport {
  target: ConfigTarget;
  diff: TransformDiff;
  backupPath: string | null;
  dryRun: boolean;
}

export function install(opts: { dryRun: boolean }): InstallReport[] {
  const targets = findConfigs();
  if (targets.length === 0) {
    throw new Error(
      "databoundary install: no Claude config found. Looked for claude_desktop_config.json under platform-specific locations.",
    );
  }
  const reports: InstallReport[] = [];
  for (const target of targets) {
    const raw = readFileSync(target.path, "utf8");
    const cfg = JSON.parse(raw) as ClaudeConfig;
    const { cfg: next, diff } = transformConfig(cfg, "wrap");
    let backupPath: string | null = null;
    if (!opts.dryRun && diff.wrapped.length > 0) {
      backupPath = writeBackup(target.path, raw);
      writeConfig(target.path, next);
    }
    reports.push({ target, diff, backupPath, dryRun: opts.dryRun });
  }
  return reports;
}

export interface UninstallReport {
  target: ConfigTarget;
  restoredFrom: string | null;
  diff: TransformDiff | null;
  dryRun: boolean;
}

export function uninstall(opts: { dryRun: boolean }): UninstallReport[] {
  const targets = findConfigs();
  if (targets.length === 0) {
    throw new Error(
      "databoundary uninstall: no Claude config found.",
    );
  }
  const reports: UninstallReport[] = [];
  for (const target of targets) {
    // Prefer restoring the most recent backup verbatim — that's the most
    // faithful undo, since it includes any keys we didn't model. Fall back to
    // structural unwrap only when no backup exists.
    const backup = findLatestBackup(target.path);
    if (backup) {
      if (!opts.dryRun) {
        const raw = readFileSync(backup, "utf8");
        writeFileSync(target.path, raw, "utf8");
      }
      reports.push({ target, restoredFrom: backup, diff: null, dryRun: opts.dryRun });
      continue;
    }
    const raw = readFileSync(target.path, "utf8");
    const cfg = JSON.parse(raw) as ClaudeConfig;
    const { cfg: next, diff } = transformConfig(cfg, "unwrap");
    if (!opts.dryRun && diff.wrapped.length > 0) {
      writeConfig(target.path, next);
    }
    reports.push({ target, restoredFrom: null, diff, dryRun: opts.dryRun });
  }
  return reports;
}
