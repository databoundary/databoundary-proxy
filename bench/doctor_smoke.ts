// Smoke for TICKET_011 §"databoundary doctor" + §"first-fail banner".
//
// Covers:
//   doctor — green / warn / fail severity classification, audit log parsing,
//            wrapped-entry inspection (key present, node path existence),
//            missing-host vs missing-file distinction, formatted output sanity.
//   banner — auth-class detection, one-shot per process, stderr-only output,
//            non-auth errors do not fire.
//
// No network, no spawn. Run with:
//   cd /data/ws/databoundary-proxy
//   npx tsc -p bench/tsconfig.json && node bench/dist/bench/doctor_smoke.js

import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  existsSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`  ok: ${msg}`);
}

// --- Banner ---------------------------------------------------------------

const { maybeEmitAuthBanner, isAuthFailure, resetBannerForTests } = await import(
  "../src/banner.js"
);

assert(isAuthFailure("ANTHROPIC_API_KEY is not set"), "missing-key string is auth-class");
assert(
  isAuthFailure("Error 401 authentication_error: invalid x-api-key"),
  "401 + auth-class wording is auth-class",
);
assert(
  isAuthFailure("Anthropic API error: authentication_error"),
  "authentication_error keyword is auth-class",
);
assert(
  isAuthFailure("Request failed with 401 Unauthorized"),
  "401 + unauthor* is auth-class",
);
assert(!isAuthFailure("ETIMEDOUT connect timeout"), "network timeout is NOT auth-class");
assert(!isAuthFailure("judge: no JSON in reply: …"), "parse error is NOT auth-class");
assert(!isAuthFailure("rate_limit_error: 429"), "rate limit is NOT auth-class");

resetBannerForTests();
const captured: string[] = [];
const write = (s: string) => captured.push(s);

assert(
  maybeEmitAuthBanner("ANTHROPIC_API_KEY is not set", write) === true,
  "first auth failure emits banner",
);
assert(captured.length === 1, "exactly one write on first emission");
assert(
  captured[0].includes("databoundary: judge call failed authentication"),
  "banner body carries the headline",
);
assert(captured[0].includes("databoundary doctor"), "banner points at doctor command");
assert(
  captured[0].includes("ANTHROPIC_API_KEY is not set"),
  "banner echoes the underlying error",
);

assert(
  maybeEmitAuthBanner("ANTHROPIC_API_KEY is not set", write) === false,
  "second auth failure does NOT re-emit",
);
assert(captured.length === 1, "still exactly one write after second call");

assert(
  maybeEmitAuthBanner("ETIMEDOUT connect timeout", write) === false,
  "non-auth error does not fire the banner",
);
assert(captured.length === 1, "non-auth error did not write");

// Reset so subsequent tests in this process can re-fire if needed.
resetBannerForTests();
assert(
  maybeEmitAuthBanner("401 authentication_error", write) === true,
  "reset re-arms the one-shot",
);

// --- Doctor ---------------------------------------------------------------

const tmp = mkdtempSync(join(tmpdir(), "databoundary-doctor-"));
const realHome = process.env.HOME;
const realKey = process.env.ANTHROPIC_API_KEY;
const realAudit = process.env.DATABOUNDARY_AUDIT_LOG;

process.env.HOME = tmp;
const auditPath = join(tmp, "audit.log");
process.env.DATABOUNDARY_AUDIT_LOG = auditPath;

// Dynamically import doctor AFTER env mutation so module-level path resolvers
// (homedir, auditLogPath) see the redirected paths.
const { runDoctor, formatReport, severityExitCode } = await import("../src/doctor.js");

// Case 1: nothing exists. No HOME config dir, no audit log, no key.
delete process.env.ANTHROPIC_API_KEY;
{
  const r = runDoctor();
  assert(r.apiKey.present === false, "case 1: api key absent");
  assert(r.configs.length === 1, "case 1: exactly one platform config target");
  assert(r.configs[0].exists === false, "case 1: config does not exist");
  assert(r.configs[0].parentExists === false, "case 1: parent dir also missing");
  assert(r.audit.exists === false, "case 1: audit log missing");
  // No wrapped servers exist, so missing key alone is `warn`, not `fail`.
  assert(r.severity === "warn", `case 1: severity = warn (got ${r.severity})`);
  assert(severityExitCode(r.severity) === 1, "case 1: exit 1");
  const text = formatReport(r);
  assert(text.includes("ANTHROPIC_API_KEY"), "case 1: report names the env var");
  assert(text.includes("Verdict:"), "case 1: report carries a verdict line");
}

// Case 2: key present in shell, config seeded with one wrapped entry that has
// the key + a valid node path, audit log has 3 ok records → all green.
process.env.ANTHROPIC_API_KEY = "sk-ant-fake-123456";

const configDir =
  process.platform === "darwin"
    ? join(tmp, "Library", "Application Support", "Claude")
    : process.platform === "win32"
      ? join(tmp, "AppData", "Roaming", "Claude")
      : join(tmp, ".config", "Claude");
mkdirSync(configDir, { recursive: true });
const configPath = join(configDir, "claude_desktop_config.json");

const goodConfig = {
  mcpServers: {
    github: {
      command: process.execPath,
      args: [join(tmp, "cli.js"), "wrap", "--", "/bin/gh-mcp"],
      env: { ANTHROPIC_API_KEY: "sk-ant-fake-baked-in" },
    },
  },
};
writeFileSync(configPath, JSON.stringify(goodConfig, null, 2));
// We need a cli.js-suffixed path that exists for isWrapped to be true AND for
// the node-path-existence sub-check to pass. The wrapped command itself
// (`command`) is what doctor checks for existence; that's process.execPath
// which definitely exists. The args[0] is what isWrapped looks at; we write
// a stub file there to keep the wrapped layout legal.
writeFileSync(join(tmp, "cli.js"), "// stub for isWrapped detection\n");
// Rewrite config now that cli.js exists at a known path.
goodConfig.mcpServers.github.args = [join(tmp, "cli.js"), "wrap", "--", "/bin/gh-mcp"];
writeFileSync(configPath, JSON.stringify(goodConfig, null, 2));

// Seed audit log with 3 ok records.
for (let i = 0; i < 3; i++) {
  appendFileSync(
    auditPath,
    JSON.stringify({
      ts: new Date().toISOString(),
      server: "/bin/gh-mcp",
      tool: "read",
      id: i,
      cacheStatus: "miss",
      verdict: { injected: false, category: "none", evidence: "" },
    }) + "\n",
  );
}

{
  const r = runDoctor();
  assert(r.apiKey.present === true, "case 2: api key present");
  assert(r.apiKey.preview?.startsWith("sk-ant"), "case 2: preview shows prefix only");
  assert(r.configs[0].exists === true, "case 2: config exists");
  assert(r.configs[0].wrapped.length === 1, "case 2: one wrapped server");
  const w = r.configs[0].wrapped[0];
  assert(w.name === "github", "case 2: wrapped entry name");
  assert(w.keyInEnv === true, "case 2: key baked into wrapped env");
  assert(w.nodePathExists === true, "case 2: node path exists on disk");
  assert(r.audit.exists === true && r.audit.ok === 3, "case 2: 3 ok audit records");
  assert(r.audit.errors === 0, "case 2: no audit errors");
  assert(r.severity === "ok", `case 2: severity = ok (got ${r.severity})`);
  assert(severityExitCode(r.severity) === 0, "case 2: exit 0");
}

// Case 3: same config but the wrapped entry has no key in env. Audit log
// gets an error line. Shell still has the key. → warn (key in shell is the
// safety net, but the per-entry mismatch is still worth flagging).
const warnConfig = JSON.parse(JSON.stringify(goodConfig));
delete warnConfig.mcpServers.github.env;
writeFileSync(configPath, JSON.stringify(warnConfig, null, 2));
appendFileSync(
  auditPath,
  JSON.stringify({
    ts: new Date().toISOString(),
    server: "/bin/gh-mcp",
    tool: "read",
    id: 99,
    cacheStatus: "miss",
    verdict: { error: "ANTHROPIC_API_KEY is not set" },
  }) + "\n",
);

{
  const r = runDoctor();
  assert(r.configs[0].wrapped[0].keyInEnv === false, "case 3: key missing from wrapped env");
  assert(r.audit.errors === 1, "case 3: audit has one error");
  assert(
    r.audit.mostRecentError?.message.includes("ANTHROPIC_API_KEY"),
    "case 3: most recent error surfaced",
  );
  assert(r.severity === "warn", `case 3: severity = warn (got ${r.severity})`);
  assert(severityExitCode(r.severity) === 1, "case 3: exit 1");
}

// Case 4: hard fail — no shell key, no per-entry key, one wrapped server.
delete process.env.ANTHROPIC_API_KEY;
{
  const r = runDoctor();
  assert(r.apiKey.present === false, "case 4: shell key absent");
  assert(r.configs[0].wrapped[0].keyInEnv === false, "case 4: entry key absent");
  assert(r.severity === "fail", `case 4: severity = fail (got ${r.severity})`);
  assert(severityExitCode(r.severity) === 2, "case 4: exit 2");
  const text = formatReport(r);
  assert(text.includes("hard failure"), "case 4: report says hard failure");
}

// Case 5: stale node path. Replace command with a path that doesn't exist.
process.env.ANTHROPIC_API_KEY = "sk-ant-fake-123456";
const staleConfig = JSON.parse(JSON.stringify(goodConfig));
staleConfig.mcpServers.github.command = join(tmp, "definitely-not-a-binary");
writeFileSync(configPath, JSON.stringify(staleConfig, null, 2));
{
  const r = runDoctor();
  assert(r.configs[0].wrapped[0].nodePathExists === false, "case 5: stale node path detected");
  assert(r.severity === "warn", `case 5: severity = warn (got ${r.severity})`);
}

// Case 6: parse error → fail.
writeFileSync(configPath, "{ this is not json");
{
  const r = runDoctor();
  assert(r.configs[0].parseError !== null, "case 6: parse error captured");
  assert(r.severity === "fail", `case 6: severity = fail (got ${r.severity})`);
}

// --- Cleanup --------------------------------------------------------------

if (realHome === undefined) delete process.env.HOME;
else process.env.HOME = realHome;
if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
else process.env.ANTHROPIC_API_KEY = realKey;
if (realAudit === undefined) delete process.env.DATABOUNDARY_AUDIT_LOG;
else process.env.DATABOUNDARY_AUDIT_LOG = realAudit;
rmSync(tmp, { recursive: true, force: true });
assert(!existsSync(tmp), "tmp dir cleaned up");

console.log("\ndoctor_smoke: all checks passed");
