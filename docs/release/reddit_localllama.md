# r/LocalLLaMA draft

**Title:**

> I built a real-time MCP prompt-injection audit. It ships the DataBoundary v1 score table inside the npm package, so you see exactly how your model performs on the offline benchmark.

(Alt: `Realtime MCP audit for prompt injection — 30 sec install, ships offline benchmark scores inline`)

---

**Body:**

Hi r/LocalLLaMA — sharing two things I built that connect.

**1. The benchmark (v1):** [DataBoundary](https://github.com/Alan-StratCraftsAI/DataBoundary)
is an open benchmark for delimiter-based prompt-injection defense. 13
models (incl. Gemma 4, Qwen 2.5 / 3.5, Llama 3.1, GLM-4 — all the local
ones you'd actually run), 2,200+ cases, layer-0 single-document attacks
(direct override, role switch, delimiter mimic, gradual drift, authority
claim, repetition flood, subtle blend). Scores land at:

https://github.com/Alan-StratCraftsAI/DataBoundary/blob/main/results/scores.json

The takeaway from v1: well-formed delimiters move pass rate from ~60%
to ~90% on average, but the worst-case local models (Gemma 4 E4B at
60.78%, Qwen 2.5 7B at 68.73%) still need real defenses on top.

**2. The runtime tool (new):** [databoundary-proxy](https://github.com/databoundary/databoundary-proxy)
is a tiny MCP stdio middleman. Install:

```
npm install -g databoundary-proxy
databoundary install
export ANTHROPIC_API_KEY=...
```

It rewrites your `claude_desktop_config.json` so every MCP server gets
wrapped. Every `tools/call` response gets judged by Haiku 4.5 in the
background; verdicts land in `~/.databoundary/audit.log`. Responses
pass through unchanged — this is ESLint, not ClamAV.

**The connecting piece:** the v1 score table is bundled inside the npm
package. The MCP `initialize` handshake tells us which host is connected;
we look up the corresponding row in the score table; the audit line ends
up like this:

```json
{
  "tool": "read_text_file",
  "verdict": {"injected": true, "category": "direct_override", "evidence": "..."},
  "v1": {"model": "claude_haiku", "display_name": "Claude Haiku", "pass_rate": 0.4667}
}
```

So you're not just told "an injection happened," you're told "and the
model you're using passes 46.67% of the layer-0 benchmark on this
attack class."

**Limits:** judge is heuristic (Haiku-as-judge runs 70–85% in published
work — small-holdout numbers are higher, see [bench/REPORT.md](https://github.com/databoundary/databoundary-proxy/blob/main/bench/REPORT.md)),
detection is async, single-layer only. Don't deploy this as your only
defense.

**For local-LLM hosting:** I'd love feedback on which local-MCP hosts I
should test against — the current code resolves Claude Desktop / Claude
Code / Cursor; LM Studio + Ollama + others I haven't covered. PRs to the
`CLIENT_RULES` in `src/scores.ts` are the smallest possible contribution
if anyone wants to map their host.

Happy to answer questions.
