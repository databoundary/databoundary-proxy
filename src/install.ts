import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Absolute path to the bundled cli.js, resolved relative to this module. The
// host's PATH is unreliable (macOS GUI processes, nvm/asdf/volta installs),
// so wrapped entries spawn node + cli.js directly instead of relying on the
// `databoundary` shim being on PATH.
const CLI_JS = fileURLToPath(new URL("./cli.js", import.meta.url));

// `command` written into each wrapped entry — the current node binary.
// `WRAPPER_ARGS_PREFIX` is the args head that identifies a wrapped entry.
export const WRAPPER_BIN: string = process.execPath;
export const WRAPPER_ARGS_PREFIX: readonly string[] = [CLI_JS, "wrap"];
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
 * Return all known Claude config locations for this platform. Paths are
 * returned unfiltered — install() distinguishes "file missing" (silent
 * create) from "parent dir missing" (host never installed → friendly skip).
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

  return candidates;
}

export function backupDir(): string {
  return join(homedir(), ".databoundary", "backups");
}

function ensureBackupDir(): string {
  const dir = backupDir();
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Identify a wrapped entry by the args head (`<absolute cli.js> wrap …`)
// rather than the command field — command is now a node path that varies
// per machine / node version, but the cli.js basename is stable.
export function isWrapped(entry: McpServerEntry): boolean {
  const args = entry.args ?? [];
  const first = args[0];
  if (typeof first !== "string") return false;
  return (first.endsWith("/cli.js") || first.endsWith("\\cli.js")) && args[1] === WRAPPER_MARKER;
}

export interface WrapEntryOptions {
  /** Override the node binary written into command. */
  binPath?: string;
  /** Merge into the wrapped entry's env. Existing keys win — host-set values
   *  are not clobbered, e.g. the user can override the injected key by hand. */
  injectEnv?: Record<string, string>;
}

/**
 * Build a new entry that delegates to the proxy. The original command and
 * args land after `--`, mirroring the manual `databoundary wrap -- <cmd>`
 * invocation users would otherwise write by hand.
 */
export function wrapEntry(entry: McpServerEntry, opts: WrapEntryOptions = {}): McpServerEntry {
  if (isWrapped(entry)) return entry;
  const wrappedArgs = [...WRAPPER_ARGS_PREFIX, "--", entry.command, ...(entry.args ?? [])];
  const command = opts.binPath ?? WRAPPER_BIN;
  const mergedEnv = mergeEnv(entry.env, opts.injectEnv);
  const next: McpServerEntry = { ...entry, command, args: wrappedArgs };
  if (mergedEnv) next.env = mergedEnv;
  return next;
}

function mergeEnv(
  existing: Record<string, string> | undefined,
  inject: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!inject || Object.keys(inject).length === 0) return existing;
  // Existing values take precedence — if the user already pinned a key in
  // their config, we don't overwrite it.
  return { ...inject, ...(existing ?? {}) };
}

export function unwrapEntry(entry: McpServerEntry): McpServerEntry {
  if (!isWrapped(entry)) return entry;
  const args = entry.args ?? [];
  // args layout is [<cli.js>, "wrap", "--", origCmd, ...origArgs]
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

export function transformConfig(
  cfg: ClaudeConfig,
  mode: "wrap" | "unwrap",
  wrapOpts: WrapEntryOptions = {},
): { cfg: ClaudeConfig; diff: TransformDiff } {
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
        next[name] = wrapEntry(entry, wrapOpts);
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
  /** Set when the config file (and possibly its parent dir) did not exist
   *  and we initialized an empty `{mcpServers:{}}` template. */
  created: boolean;
  /** Set when --no-create was passed and we skipped a non-existent config. */
  skippedMissing: boolean;
  /** Set when the parent directory does not exist (host never installed). */
  skippedHostMissing: boolean;
  /** Whether env injection contributed any keys to wrapped entries. */
  injectedKeys: string[];
}

export interface InstallOptions {
  dryRun: boolean;
  /** Skip silent-creation of a missing config file (old 0.1.0 behavior). */
  noCreate?: boolean;
  /** Env map merged into each wrapped entry's env. Empty/undefined → no
   *  injection. The caller (cli.ts) is responsible for sourcing values from
   *  process.env / prompts / --key-from-env. */
  injectEnv?: Record<string, string>;
  /** Override the node binary path written to wrapped entries. */
  binPath?: string;
}

/**
 * Refuse to write absolute paths into config when this process is running
 * out of npx's temp cache — those paths get GC'd and the wrapped entry
 * breaks on the next host launch. The caller should have installed
 * databoundary-proxy globally first.
 */
function detectNpxTempInstall(): string | null {
  const execpath = process.env.npm_execpath ?? "";
  if (execpath.includes("npx")) return execpath;
  if (CLI_JS.includes("/_npx/") || CLI_JS.includes("\\_npx\\")) return CLI_JS;
  return null;
}

export function install(opts: InstallOptions): InstallReport[] {
  const npxPath = detectNpxTempInstall();
  if (npxPath) {
    throw new Error(
      `databoundary install: refusing to write absolute paths from an npx temporary install (${npxPath}). ` +
        "Run `npm install -g databoundary-proxy` first, then re-run `databoundary install`.",
    );
  }

  const targets = findConfigs();
  if (targets.length === 0) {
    // We always seed at least one platform candidate, so this is unreachable
    // unless platform detection itself fails. Keep the message terse.
    throw new Error("databoundary install: no candidate config path for this platform.");
  }

  const wrapOpts: WrapEntryOptions = {
    binPath: opts.binPath,
    injectEnv: opts.injectEnv,
  };
  const injectedKeyNames = Object.keys(opts.injectEnv ?? {});

  const reports: InstallReport[] = [];
  for (const target of targets) {
    const fileExists = existsSync(target.path);
    const parentDir = dirname(target.path);
    const parentExists = existsSync(parentDir);

    if (!fileExists) {
      if (!parentExists) {
        // Parent dir missing = host never installed or never launched. Don't
        // create an orphaned config in a phantom dir — friendly skip instead.
        reports.push({
          target,
          diff: { wrapped: [], skipped: [] },
          backupPath: null,
          dryRun: opts.dryRun,
          created: false,
          skippedMissing: false,
          skippedHostMissing: true,
          injectedKeys: [],
        });
        continue;
      }
      if (opts.noCreate) {
        reports.push({
          target,
          diff: { wrapped: [], skipped: [] },
          backupPath: null,
          dryRun: opts.dryRun,
          created: false,
          skippedMissing: true,
          skippedHostMissing: false,
          injectedKeys: [],
        });
        continue;
      }
      // Silent create: empty mcpServers template, no servers to wrap on this
      // pass, but the file is now in place for future installs.
      if (!opts.dryRun) {
        mkdirSync(parentDir, { recursive: true });
        writeConfig(target.path, { mcpServers: {} });
      }
      reports.push({
        target,
        diff: { wrapped: [], skipped: [] },
        backupPath: null,
        dryRun: opts.dryRun,
        created: true,
        skippedMissing: false,
        skippedHostMissing: false,
        injectedKeys: [],
      });
      continue;
    }

    const raw = readFileSync(target.path, "utf8");
    const cfg = JSON.parse(raw) as ClaudeConfig;
    const { cfg: next, diff } = transformConfig(cfg, "wrap", wrapOpts);
    let backupPath: string | null = null;
    if (!opts.dryRun && diff.wrapped.length > 0) {
      backupPath = writeBackup(target.path, raw);
      writeConfig(target.path, next);
    }
    reports.push({
      target,
      diff,
      backupPath,
      dryRun: opts.dryRun,
      created: false,
      skippedMissing: false,
      skippedHostMissing: false,
      injectedKeys: diff.wrapped.length > 0 ? injectedKeyNames : [],
    });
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
  // findConfigs no longer filters by existence; uninstall ignores paths
  // where the file is missing (nothing to undo).
  const targets = findConfigs().filter((t) => existsSync(t.path));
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
