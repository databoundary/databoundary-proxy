# awesome-mcp PR draft

**PR title:**

> Add databoundary-proxy (runtime prompt-injection audit middleman)

---

**Listing entry (proposed for the "Security" / "Defense" section):**

```markdown
- [databoundary-proxy](https://github.com/databoundary/databoundary-proxy) —
  Stdio middleman that audits every MCP `tools/call` response for prompt
  injection using Claude Haiku 4.5. Async detection, local JSONL audit
  log, baseline-behavior cache, single-command install. Ships with the
  DataBoundary v1 benchmark score table so audit output references the
  offline pass rate for the host model.
```

If awesome-mcp has no security section yet, propose adding one with this
entry as the first item.

---

**PR description:**

This PR adds [databoundary-proxy](https://github.com/databoundary/databoundary-proxy),
a runtime prompt-injection audit for MCP stdio servers.

Why it fits awesome-mcp:
- Pure MCP-spec, no host fork, no SDK patch — installs by rewriting
  `mcpServers.<name>.command` to `databoundary wrap -- <original command>`.
- Single npm install: `npm install -g databoundary-proxy && databoundary install`.
- Backs up host config to `~/.databoundary/backups/`; `databoundary uninstall`
  restores cleanly.
- Async detection, response passthrough unchanged — usable today on
  Claude Desktop / Claude Code / Cursor without changing how anything
  feels.

Scope is honest about being heuristic + audit, not antivirus. Bench
report: https://github.com/databoundary/databoundary-proxy/blob/main/bench/REPORT.md

The repo also pins itself to an upstream benchmark
([DataBoundary v1](https://github.com/Alan-StratCraftsAI/DataBoundary))
that scores 13 models on 2,200+ delimiter-injection cases. The v1 score
table is bundled in the npm package and surfaced in every audit record
— so users can immediately tell how the host model performs on the
offline benchmark.

License: MIT. npm: `databoundary-proxy` (unscoped). GitHub org:
`databoundary` (org-owned, not a personal account).
