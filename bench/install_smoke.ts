// Smoke test for TICKET_011 (install UX fixes). Covers:
//   pit 2: WRAPPER_BIN is process.execPath (absolute node), args start with
//          the absolute cli.js path; isWrapped detects via args.
//   pit 1: ANTHROPIC_API_KEY is merged into each wrapped server's env.
//   pit 3: missing config file with existing parent dir is silently created;
//          --no-create skips it; missing parent dir → friendly skip.
//
// No network, no spawn. Run with:
//   cd /data/ws/databoundary-proxy
//   npx tsc -p bench/tsconfig.json && node bench/dist/bench/install_smoke.js

import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WRAPPER_BIN,
  WRAPPER_ARGS_PREFIX,
  isWrapped,
  wrapEntry,
  unwrapEntry,
  transformConfig,
  type ClaudeConfig,
  type McpServerEntry,
} from "../src/install.js";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`  ok: ${msg}`);
}

// --- pit 2: WRAPPER_BIN + args layout -------------------------------------

assert(WRAPPER_BIN === process.execPath, "WRAPPER_BIN is process.execPath");
assert(WRAPPER_ARGS_PREFIX.length === 2, "ARGS prefix has two entries");
assert(
  WRAPPER_ARGS_PREFIX[0].endsWith("/cli.js") || WRAPPER_ARGS_PREFIX[0].endsWith("\\cli.js"),
  "ARGS prefix[0] is an absolute cli.js path",
);
assert(WRAPPER_ARGS_PREFIX[1] === "wrap", "ARGS prefix[1] is the 'wrap' marker");

const origEntry: McpServerEntry = {
  command: "/usr/local/bin/some-mcp-server",
  args: ["--flag", "x"],
};

const wrapped = wrapEntry(origEntry);
assert(wrapped.command === process.execPath, "wrapped command is node abs path");
assert(wrapped.args?.[0] === WRAPPER_ARGS_PREFIX[0], "wrapped args[0] = cli.js abs path");
assert(wrapped.args?.[1] === "wrap", "wrapped args[1] = wrap marker");
assert(wrapped.args?.[2] === "--", "wrapped args[2] = separator");
assert(wrapped.args?.[3] === origEntry.command, "wrapped args carry original command");
assert(wrapped.args?.[4] === "--flag", "wrapped args preserve orig args[0]");
assert(wrapped.args?.[5] === "x", "wrapped args preserve orig args[1]");

assert(isWrapped(wrapped) === true, "isWrapped detects the new args-marker layout");
assert(isWrapped(origEntry) === false, "isWrapped returns false on bare entry");

// Reverse direction: unwrap recovers the original command+args.
const unwrapped = unwrapEntry(wrapped);
assert(unwrapped.command === origEntry.command, "unwrap restores original command");
assert(unwrapped.args?.length === 2, "unwrap restores arg count");
assert(unwrapped.args?.[0] === "--flag" && unwrapped.args?.[1] === "x", "unwrap restores orig args");

// --bin-path override
const wrappedCustomBin = wrapEntry(origEntry, { binPath: "/opt/custom/bin/node" });
assert(wrappedCustomBin.command === "/opt/custom/bin/node", "--bin-path overrides command");

// --- pit 1: env injection -------------------------------------------------

const injected = wrapEntry(origEntry, { injectEnv: { ANTHROPIC_API_KEY: "sk-ant-test" } });
assert(injected.env?.ANTHROPIC_API_KEY === "sk-ant-test", "injectEnv merges ANTHROPIC_API_KEY");

// Existing env in the original entry must NOT be overwritten by injection —
// the user's pinned value wins.
const entryWithEnv: McpServerEntry = {
  command: "/bin/x",
  env: { ANTHROPIC_API_KEY: "user-pinned" },
};
const injectedPinned = wrapEntry(entryWithEnv, { injectEnv: { ANTHROPIC_API_KEY: "sk-ant-test" } });
assert(
  injectedPinned.env?.ANTHROPIC_API_KEY === "user-pinned",
  "injectEnv does not clobber existing entry env",
);

// transformConfig should thread injectEnv through to every wrapped entry.
const cfg: ClaudeConfig = {
  mcpServers: {
    a: { command: "/bin/a" },
    b: { command: "/bin/b", env: { FOO: "1" } },
  },
};
const { cfg: tcfg } = transformConfig(cfg, "wrap", { injectEnv: { ANTHROPIC_API_KEY: "k" } });
const sA = tcfg.mcpServers!.a;
const sB = tcfg.mcpServers!.b;
assert(sA.env?.ANTHROPIC_API_KEY === "k", "transformConfig injects into entry without env");
assert(sB.env?.ANTHROPIC_API_KEY === "k" && sB.env?.FOO === "1", "transformConfig merges with existing env");

// --- pit 3: silent create / --no-create / missing parent ------------------
//
// install() reads platform/HOME via os.homedir(). Override HOME to redirect
// the macOS/Linux candidate path under a tmp dir. (Windows uses APPDATA, not
// HOME, so we sniff platform and only run the file-tests on POSIX-ish hosts.)

const tmp = mkdtempSync(join(tmpdir(), "databoundary-install-"));
const realHome = process.env.HOME;
process.env.HOME = tmp;

// Re-import install dynamically after env mutation so any path resolved at
// call-time picks up the new HOME. (findConfigs uses os.homedir() which
// reads process.env.HOME on POSIX.)
const { install } = await import("../src/install.js");

if (process.platform === "darwin" || process.platform === "linux") {
  // Case A: parent dir does not exist → friendly skip, no file written.
  const r1 = install({ dryRun: false });
  assert(r1.length === 1, "one platform candidate");
  assert(r1[0].skippedHostMissing === true, "missing parent dir → skippedHostMissing");
  assert(!existsSync(r1[0].target.path), "no config file created when parent missing");

  // Case B: parent dir exists, file missing → silent create.
  const parent =
    process.platform === "darwin"
      ? join(tmp, "Library", "Application Support", "Claude")
      : join(tmp, ".config", "Claude");
  mkdirSync(parent, { recursive: true });
  const r2 = install({ dryRun: false });
  assert(r2[0].created === true, "missing file + present parent → created");
  assert(existsSync(r2[0].target.path), "config file now exists on disk");
  const seeded = JSON.parse(readFileSync(r2[0].target.path, "utf8")) as ClaudeConfig;
  assert(seeded.mcpServers !== undefined && Object.keys(seeded.mcpServers).length === 0,
    "seeded config has empty mcpServers");

  // Case C: file exists with one bare server + key in env → wrap + inject.
  writeFileSync(
    r2[0].target.path,
    JSON.stringify({ mcpServers: { github: { command: "/bin/gh-mcp" } } }, null, 2),
  );
  const r3 = install({ dryRun: false, injectEnv: { ANTHROPIC_API_KEY: "sk-live" } });
  assert(r3[0].diff.wrapped.includes("github"), "github entry wrapped on second pass");
  assert(r3[0].injectedKeys.includes("ANTHROPIC_API_KEY"), "report flags injected key");
  const after = JSON.parse(readFileSync(r3[0].target.path, "utf8")) as ClaudeConfig;
  const g = after.mcpServers!.github;
  assert(g.command === process.execPath, "wrapped github.command is node abs path");
  assert(g.env?.ANTHROPIC_API_KEY === "sk-live", "wrapped github.env carries injected key");

  // Case D: --no-create with file already present is a no-op for file
  // existence; with file removed it must NOT recreate.
  rmSync(r3[0].target.path);
  const r4 = install({ dryRun: false, noCreate: true });
  assert(r4[0].skippedMissing === true, "--no-create flags skippedMissing");
  assert(!existsSync(r4[0].target.path), "--no-create does not write the file");
}

// Cleanup
if (realHome === undefined) delete process.env.HOME;
else process.env.HOME = realHome;
rmSync(tmp, { recursive: true, force: true });

console.log("install_smoke: all checks passed");
