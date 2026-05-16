// `databoundary doctor` — one-shot self-check for the three onboarding pits
// addressed in TICKET_011. The goal is to give a user who has already run
// `databoundary install` a way to confirm "is this actually wired up?" without
// reading code or staring at audit lines.
//
// We never call the judge API from doctor — it's a configuration audit, not a
// liveness probe. Liveness shows up indirectly through the audit log.

import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  findConfigs,
  isWrapped,
  type ClaudeConfig,
  type ConfigTarget,
  type McpServerEntry,
} from "./install.js";
import { auditLogPath } from "./audit.js";

const CLI_JS = fileURLToPath(new URL("./cli.js", import.meta.url));

export type Severity = "ok" | "warn" | "fail";

export interface ApiKeyCheck {
  envVar: string;
  present: boolean;
  /** First six chars only — enough to confirm "yes this is the one I think it
   *  is" without leaking the rest. */
  preview: string | null;
}

export interface CliCheck {
  cliPath: string;
  absolute: boolean;
}

export interface WrappedEntryCheck {
  name: string;
  /** Resolved node binary baked into the entry (`command`). */
  nodePath: string;
  /** Whether nodePath currently exists on disk. nvm/asdf node upgrades make
   *  the absolute path go stale; that's the canonical doctor symptom. */
  nodePathExists: boolean;
  /** Whether ANTHROPIC_API_KEY exists in the entry's env block. */
  keyInEnv: boolean;
}

export interface ConfigCheck {
  target: ConfigTarget;
  exists: boolean;
  /** True when `exists` is false but the parent dir is present — i.e. host is
   *  installed but no MCP config yet. We don't classify this as failure, just
   *  inform: a fresh `databoundary install` will seed it. */
  parentExists: boolean;
  parseError: string | null;
  wrapped: WrappedEntryCheck[];
  bareServers: string[];
}

export interface AuditCheck {
  path: string;
  exists: boolean;
  totalScanned: number;
  ok: number;
  errors: number;
  mostRecentError: { ts: string; message: string } | null;
}

export interface DoctorReport {
  apiKey: ApiKeyCheck;
  cli: CliCheck;
  configs: ConfigCheck[];
  audit: AuditCheck;
  /** Overall severity = max(component severities). Exit code derived from this. */
  severity: Severity;
}

const AUDIT_SCAN_LIMIT = 50;

export function runDoctor(): DoctorReport {
  const apiKey = checkApiKey();
  const cli = checkCli();
  const configs = findConfigs().map(checkConfig);
  const audit = checkAudit();
  const severity = aggregateSeverity(apiKey, cli, configs, audit);
  return { apiKey, cli, configs, audit, severity };
}

function checkApiKey(): ApiKeyCheck {
  const raw = process.env.ANTHROPIC_API_KEY;
  const present = typeof raw === "string" && raw.trim().length > 0;
  return {
    envVar: "ANTHROPIC_API_KEY",
    present,
    preview: present ? `${raw!.trim().slice(0, 6)}…REDACTED` : null,
  };
}

function checkCli(): CliCheck {
  // CLI_JS is always absolute (it's resolved via import.meta.url at module
  // load), but we still flag the rare case where it doesn't start with `/`
  // (Windows uses `C:\` which is also absolute but won't begin with `/`).
  const absolute = /^([A-Za-z]:[\\/]|[\\/])/.test(CLI_JS);
  return { cliPath: CLI_JS, absolute };
}

function checkConfig(target: ConfigTarget): ConfigCheck {
  const exists = existsSync(target.path);
  const parentExists = exists || existsSync(parentOf(target.path));
  if (!exists) {
    return {
      target,
      exists: false,
      parentExists,
      parseError: null,
      wrapped: [],
      bareServers: [],
    };
  }

  let cfg: ClaudeConfig;
  try {
    cfg = JSON.parse(readFileSync(target.path, "utf8")) as ClaudeConfig;
  } catch (err) {
    return {
      target,
      exists: true,
      parentExists: true,
      parseError: err instanceof Error ? err.message : String(err),
      wrapped: [],
      bareServers: [],
    };
  }

  const wrapped: WrappedEntryCheck[] = [];
  const bareServers: string[] = [];
  const servers = cfg.mcpServers ?? {};
  for (const [name, entry] of Object.entries(servers)) {
    if (isWrapped(entry)) wrapped.push(inspectWrapped(name, entry));
    else bareServers.push(name);
  }
  return { target, exists: true, parentExists: true, parseError: null, wrapped, bareServers };
}

function inspectWrapped(name: string, entry: McpServerEntry): WrappedEntryCheck {
  const nodePath = entry.command;
  const nodePathExists = (() => {
    try {
      return existsSync(nodePath) && statSync(nodePath).isFile();
    } catch {
      return false;
    }
  })();
  const keyInEnv =
    !!entry.env && typeof entry.env.ANTHROPIC_API_KEY === "string" &&
    entry.env.ANTHROPIC_API_KEY.trim().length > 0;
  return { name, nodePath, nodePathExists, keyInEnv };
}

function checkAudit(): AuditCheck {
  const path = auditLogPath();
  if (!existsSync(path)) {
    return { path, exists: false, totalScanned: 0, ok: 0, errors: 0, mostRecentError: null };
  }
  // Read the whole file then take the trailing N lines. The audit log is
  // capped by callers via rotation policies that aren't in scope here, so we
  // accept O(N) for typical user-grade sizes (<10MB).
  let lines: string[];
  try {
    lines = readFileSync(path, "utf8").split("\n").filter((l) => l.length > 0);
  } catch {
    return { path, exists: true, totalScanned: 0, ok: 0, errors: 0, mostRecentError: null };
  }
  const tail = lines.slice(-AUDIT_SCAN_LIMIT);
  let ok = 0;
  let errors = 0;
  let mostRecentError: { ts: string; message: string } | null = null;
  for (const line of tail) {
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const verdict = rec.verdict as Record<string, unknown> | undefined;
    if (verdict && typeof verdict.error === "string") {
      errors += 1;
      const ts = typeof rec.ts === "string" ? rec.ts : "";
      mostRecentError = { ts, message: verdict.error };
    } else if (verdict) {
      // Both `cached: true` and full injected/category/evidence verdicts count
      // as healthy — they each mean the judge path completed without throwing.
      ok += 1;
    }
  }
  return { path, exists: true, totalScanned: tail.length, ok, errors, mostRecentError };
}

function aggregateSeverity(
  apiKey: ApiKeyCheck,
  cli: CliCheck,
  configs: ConfigCheck[],
  audit: AuditCheck,
): Severity {
  let level: Severity = "ok";
  const bump = (s: Severity) => {
    if (s === "fail" || level === "fail") level = "fail";
    else if (s === "warn") level = "warn";
  };

  // Treat shell-env absence as `warn` on its own — install bakes the key into
  // config, so shell env can be empty in a perfectly healthy setup. It only
  // becomes `fail` when there's also no key in any wrapped config entry.
  if (!apiKey.present) bump("warn");
  if (!cli.absolute) bump("warn");

  let hasAnyWrapped = false;
  let anyWrappedHasKey = false;
  for (const c of configs) {
    if (c.parseError) bump("fail");
    for (const w of c.wrapped) {
      hasAnyWrapped = true;
      if (w.keyInEnv) anyWrappedHasKey = true;
      else bump("warn");
      if (!w.nodePathExists) bump("warn");
    }
  }
  if (hasAnyWrapped && !apiKey.present && !anyWrappedHasKey) bump("fail");

  if (audit.errors > 0 && audit.ok === 0) bump("warn");
  return level;
}

function parentOf(p: string): string {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return idx > 0 ? p.slice(0, idx) : p;
}

// --- Rendering ------------------------------------------------------------

export function formatReport(report: DoctorReport): string {
  const lines: string[] = [];
  const pad = (label: string, value: string) => `  ${label.padEnd(40)} ${value}`;

  lines.push("databoundary doctor");
  lines.push("");
  lines.push(
    pad(
      `${report.apiKey.envVar} in current shell:`,
      report.apiKey.present ? `yes (${report.apiKey.preview})` : "no",
    ),
  );
  lines.push(pad("databoundary CLI:", `${report.cli.cliPath} (${report.cli.absolute ? "absolute" : "non-absolute"})`));

  for (const c of report.configs) {
    lines.push("");
    lines.push(`  ${c.target.label} config: ${c.target.path}`);
    if (!c.exists) {
      if (c.parentExists) {
        lines.push(pad("  exists:", "no (parent dir present — run `databoundary install`)"));
      } else {
        lines.push(pad("  exists:", "no (host not installed or never launched)"));
      }
      continue;
    }
    if (c.parseError) {
      lines.push(pad("  exists:", `yes but unparseable (${c.parseError})`));
      continue;
    }
    lines.push(pad("  exists:", "yes"));
    const wrappedNames = c.wrapped.map((w) => w.name).join(", ");
    lines.push(
      pad(
        "  wrapped servers:",
        c.wrapped.length === 0 ? "0" : `${c.wrapped.length} (${wrappedNames})`,
      ),
    );
    if (c.bareServers.length > 0) {
      lines.push(pad("  unwrapped servers:", `${c.bareServers.length} (${c.bareServers.join(", ")})`));
    }
    for (const w of c.wrapped) {
      const keyStatus = w.keyInEnv ? "yes" : "no  ← warn";
      lines.push(pad(`    ${w.name} key in env:`, keyStatus));
      if (!w.nodePathExists) {
        lines.push(pad(`    ${w.name} node path:`, `${w.nodePath} (missing — rerun \`databoundary install\`)`));
      }
    }
  }

  lines.push("");
  if (!report.audit.exists) {
    lines.push(pad("Audit log:", `${report.audit.path} (not created yet)`));
  } else {
    lines.push(pad("Audit log:", report.audit.path));
    lines.push(
      pad(
        `  recent verdicts (last ${AUDIT_SCAN_LIMIT}):`,
        `${report.audit.ok} ok, ${report.audit.errors} error`,
      ),
    );
    if (report.audit.mostRecentError) {
      const ago = report.audit.mostRecentError.ts;
      lines.push(pad("  most recent error:", `${report.audit.mostRecentError.message} (${ago})`));
    }
  }

  lines.push("");
  switch (report.severity) {
    case "ok":
      lines.push("Verdict: all green.");
      break;
    case "warn":
      lines.push("Verdict: warnings present. See entries marked '← warn' above.");
      break;
    case "fail":
      lines.push("Verdict: hard failure. The judge cannot run with the current configuration.");
      break;
  }
  return lines.join("\n") + "\n";
}

export function severityExitCode(s: Severity): number {
  if (s === "ok") return 0;
  if (s === "warn") return 1;
  return 2;
}
