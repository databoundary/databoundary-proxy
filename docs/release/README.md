# Release drafts

Three channels, three drafts. Not posted — these are review-ready text
to copy when the moment is right.

| File | Channel | Estimated effort once approved |
|------|---------|--------------------------------|
| [`show_hn.md`](./show_hn.md) | Hacker News "Show HN" | Paste title + body, submit |
| [`reddit_localllama.md`](./reddit_localllama.md) | r/LocalLLaMA | Paste title + body, submit |
| [`awesome_mcp_pr.md`](./awesome_mcp_pr.md) | awesome-mcp listing PR | Fork repo, add entry, open PR |

## Coordination

Coordinate timing so the three channels reinforce each other rather
than fragment attention:

1. **Land the awesome-mcp PR first.** Listings give the project a
   permanent "official-looking" home before social posts arrive — when
   HN/Reddit readers Google the project, they should see it already
   listed somewhere maintained.
2. **Show HN and r/LocalLLaMA same day, a few hours apart.** Both have
   morning-US-time peaks; HN front page lifetime is ~12h, so post HN
   first (mid-morning ET) and Reddit a few hours later.
3. **Don't cross-link in the posts themselves.** Each lands on its own
   merits; cross-posting reads as marketing.

## Pre-post checklist

Before any of the three goes out:

- [ ] `npm view databoundary-proxy version` ≥ 0.1.0 (not the 0.0.1 placeholder)
- [ ] Repo `main` is green; `npm run build` produces a clean `dist/`
- [ ] `bench/REPORT.md` is the version you want linked
- [ ] README links resolve (GitHub repo + npm package + upstream v1)
- [ ] `databoundary install --dry-run` works on a fresh laptop
- [ ] v1 README reverse link is live (`Alan-StratCraftsAI/DataBoundary`
      → `databoundary/databoundary-proxy`)
- [ ] ANTHROPIC_API_KEY guidance is current (env var, not a flag)

## Post-post tracking (parent ticket §Checkpoint)

Three-month and six-month checkpoints from the parent ticket apply:
- 3mo: GitHub stars, awesome-mcp acceptance, citation density
- 6mo: MCP stdio mode's share inside the agent ecosystem
