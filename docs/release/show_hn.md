# Show HN draft

**Title (≤80 chars; HN cap is 80):**

> Show HN: databoundary-proxy – an MCP stdio middleman that audits prompt injection

(Alt: `Show HN: A runtime MCP prompt-injection audit with offline-benchmarked scores`)

---

**Body:**

databoundary-proxy is a small Node CLI that wraps any MCP server in your
host (Claude Desktop, Claude Code, Cursor) and runs every `tools/call`
response through Claude Haiku 4.5 as a prompt-injection judge.

`npm install -g databoundary-proxy && databoundary install` rewrites your
host config so every MCP server gets wrapped. Responses still pass through
unchanged — detection is async, written to `~/.databoundary/audit.log`.
Framing is ESLint-style ("heuristic + audit"), not antivirus.

Three things I think are interesting:

1. **Delimiter-token wrapping** — each judge call generates fresh
   high-entropy START/END tokens locally. An attacker can't pre-close
   the framing because they never see the tokens. (Sanity check rejects
   the rare collision.)

2. **Behavior cache, not verdict cache** — we record
   `(server, tool) → coarse response shape` after the judge clears it.
   Same-shape responses skip the judge; drift always re-judges. Caching
   "is it safe" would defeat the point.

3. **The v1 score table ships inside the package** — every audit line
   carries the DataBoundary v1 layer-0 pass rate for the model your host
   is actually running. So you don't just see "injection detected", you
   see "injection detected; the model you're talking to passes 46.67% of
   the offline benchmark for this attack class."

Repo: https://github.com/databoundary/databoundary-proxy
npm: https://www.npmjs.com/package/databoundary-proxy
Upstream benchmark (13 models, 2,200+ cases):
https://github.com/Alan-StratCraftsAI/DataBoundary

Limits I'm up-front about: judge precision is 100% on a small (n=21)
holdout but published Haiku-as-judge work runs 70–85%, so trust the
audit log to spot patterns, not as a security guarantee. Detection is
async, so the first instance of a novel attack passes through — that's
a deliberate trade-off, not a bug. Bench report:
https://github.com/databoundary/databoundary-proxy/blob/main/bench/REPORT.md

Happy to hear what would make this actually useful in your agent stack.
