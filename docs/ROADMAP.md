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

## Next

**Phase 2 · Codebase intelligence**
- Tab autocomplete (fill-in-the-middle models: Codestral, Qwen-Coder via Ollama, or any provider)
- Codebase index: tree-sitter chunks, embeddings, local vector store, semantic `search_codebase` tool
- MCP client: connect MCP servers (settings + `.product/mcp.json`), tools available to the agent
- Rules: `.product/rules/*.md` with globs, user rules UI
- / commands in the composer (/plan, /review, /test, /explain, custom team commands)

**Phase 3 · Agent workbench**
- Agents window: full-screen agent layout (sessions | chat | editor or browser)
- Parallel agents in git worktrees so they never collide; best-of-N across models
- Browser: element picker that sends DOM/CSS context to the agent (design mode), console and network capture
- Product CLI (`product-agent`): same agent in the terminal with / commands, @ files, ! shell
- Image input (screenshots, mockups) in chat

**Phase 4 · Platform**
- Accounts, subscriptions and a model proxy (no API key needed)
- Cloud agents: run sessions in containers, hand off from desktop ("move to cloud")
- PR review bot for GitHub; Slack app to start agents from a thread
- Teams: shared rules and commands, usage analytics, SSO, audit logs, privacy mode
- Code signing, auto-update, macOS and Linux builds
