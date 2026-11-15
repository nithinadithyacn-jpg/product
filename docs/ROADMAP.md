# Product roadmap

Product is an AI-native code editor built on Code - OSS. Design language: graphite and crisp white.

## Done

**Phase 0 · Foundation** (v0.1.0)
- Fork of VS Code 1.146.0, rebranded as Product, Open VSX marketplace, Windows installer via GitHub Actions and Releases

**Phase 1 · Core AI** (v0.1.0–v0.1.1)
- Agent chat that reads, searches, edits and creates files and runs commands with approval
- Providers: Anthropic, OpenAI, Gemini, Ollama, OpenRouter, any OpenAI-compatible endpoint
- Review bar with per-file diff, accept and reject; checkpoints per message; Ctrl+K inline edit
- Extension installs without Microsoft signature service

**Phase 1.5 · Agent workspace and design** (v0.2.0)
- Product Dark / Product Light themes (graphite + white), new icon, activity bar on top
- Agents view: multiple agent sessions, run in parallel, grouped as Running / Needs review / Today / This week, saved per workspace
- Redesigned chat: prompt cards, compact activity lines, file cards with +/- that open diffs, "Worked for" timing
- Plan mode: researches, asks clarifying questions, writes `.product/plans/*.md` with a task checklist, Build button implements it
- Questions card (agent can ask multiple-choice questions mid-task)
- @ file mentions with fuzzy search; built-in browser (`open_browser` tool, Product AI: Open Browser)
- No VS Code welcome page on startup

**Phase 2 · Codebase intelligence** (v0.3.0)
- Tab: ghost-text completions; native fill-in-the-middle for Codestral and Ollama (e.g. qwen2.5-coder), prompt-based for Claude Haiku / Gemini Flash; status bar toggle
- Codebase index: symbol-aligned chunks, code-aware BM25 with stemming, incremental updates, `search_codebase` agent tool (offline, no API needed)
- MCP client: stdio and streamable HTTP servers from settings or `.product/mcp.json`; tools appear to the agent with approval; read-only tools in Plan/Ask
- Rules: `.product/rules/*.md` with `globs` / `alwaysApply` frontmatter, applied by active and @-mentioned files
- / commands: /plan /ask /fix /test /explain /review /commit /rules, plus team commands from `.product/commands/*.md`
- Editor problems (errors/warnings) included in the agent's context
- Optional semantic search (`productAi.index.embeddings`: OpenAI, Gemini or local Ollama), cached on disk and blended with keyword ranking

**Quality and settings** (after v0.3.0)
- Product AI Settings page: providers and keys, model list, default model, Tab model, semantic search, agent behaviour, personal rules, MCP status
- Linux CI smoke test: starts a real Product window, runs an agent task end to end against a mock model and checks review/reject, Agents Window, Product Browser and the index
- Fix: agent waits for file stats before finishing (status and diff counts are final)

**Phase 3a · Parallel agents** (v0.3.0)
- Worktrees: start an agent in an isolated git worktree (composer → Worktree); Apply merges back per file with a 3-way merge that keeps your uncommitted edits, conflicts get markers; branch keeps a commit
- Best of N: run one task with several models at once, each in its own worktree, compare in the Agents list and apply the winner
- Images: paste or drop screenshots/mockups into the composer (Claude, OpenAI, Gemini vision)
- Product Browser: local dev servers open beside the editor through a proxy; Design mode (Select → click any element → selector, HTML and computed styles go to the agent); console errors captured and readable by the agent (`read_browser_console`); hot reload passes through
- Agents Window (Ctrl+Alt+A or the button on the Agents view): full-width agent layout with sessions on the left and the conversation centred; files, diffs and Product Browser open beside it
- Product CLI: `product-agent` in Product's terminal (no Node install needed): interactive session with / commands, @ files, ! shell, or `-p "task" --yes` for scripts; keys from env or `product-agent key <provider>`

## Next

**Phase 2.5 · Later intelligence upgrades**
- Tab next-edit prediction (jump to the next likely edit)

**Phase 3 · Agent workbench**
- Browser: network capture, screenshots for the agent

**Phase 4 · Platform** (needs your decisions first, see [PHASE4_DECISIONS.md](PHASE4_DECISIONS.md))
- Accounts, subscriptions and a model proxy (no API key needed)
- Cloud agents: run sessions in containers, hand off from desktop ("move to cloud")
- PR review bot for GitHub; Slack app to start agents from a thread
- Teams: shared rules and commands, usage analytics, SSO, audit logs, privacy mode
- Code signing, auto-update, macOS and Linux builds
