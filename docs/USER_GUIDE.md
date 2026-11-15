# Product user guide

## First run

1. Install `ProductSetup.exe` from the latest release. If Windows SmartScreen appears: **More info → Run anyway** (the installer isn't code-signed yet).
2. **File → Open Folder** and pick a project.
3. The **Agents** view opens on the left. In the composer's model menu choose **Set API key…** and paste a key (Anthropic, OpenAI, Gemini, Mistral or OpenRouter). Ollama needs no key.

## Agents

| Do this | How |
|---|---|
| Start an agent | Type in the composer and press Enter. **Ctrl+Shift+L** starts a new agent |
| Run several at once | Start another agent while one is working; all of them are listed in **Agents**, grouped as Running, Needs review, Today and This week |
| Pick a mode | **Agent** edits files and runs commands · **Plan** researches, asks questions, writes `.product/plans/*.md`, then **Build** implements it · **Ask** only reads |
| Add a file as context | Type `@` and pick a file |
| Use a command | Type `/`: `/plan` `/ask` `/fix` `/test` `/explain` `/review` `/commit` `/rules`, plus your own from `.product/commands/*.md` |
| Add a screenshot | Paste or drag an image into the composer |
| Review changes | Each edited file appears as a card: click it for the diff. The bar above the composer has **Accept all / Reject all** and per-file ✓ / ✕ |
| Undo a whole message | **Restore checkpoint** under your message puts every file back and returns the text to the composer |
| Full-screen layout | **Ctrl+Alt+A** (or the layout button on the Agents view) opens the Agents Window |

### Worktrees and Best of N (git projects)
In a new agent, set the composer's **Local** menu to **Worktree** and the agent works in an isolated copy of your repo. When it's done, **Apply** merges its changes into your folder and keeps your uncommitted edits; overlapping edits get conflict markers. **Best of N…** runs one task with several models at once, each in its own worktree, so you can compare them and apply the best one.

## In the editor

- **Ctrl+K**: select code, describe a change, then **Ctrl+Enter** keeps it and **Ctrl+Backspace** undoes it. With nothing selected it writes new code at the cursor.
- **Ctrl+L**: opens the chat with the selected lines attached.
- **Tab**: grey ghost-text suggestions as you type; Tab accepts. The **Tab** item in the status bar turns it on or off and picks the model. It's free and local with Ollama: `"productAi.tab.model": { "provider": "ollama", "id": "qwen2.5-coder:1.5b" }`.

## Product Browser

**Product AI: Open Browser** (or ask the agent to open your app) shows a local dev server beside the editor.
- **Select** (Design mode): click any element and its selector, HTML and styles go into the chat, so you can say "make this button match the header".
- When the page logs errors, a red **N errors** shows in the browser bar; the agent can read them with `read_browser_console`.

## Project setup for agents

| File | Purpose |
|---|---|
| `.product/rules.md` or `AGENTS.md` | Always-on instructions (run `/rules` to generate them) |
| `.product/rules/*.md` | Rules for specific files: front matter `globs: src/**/*.ts` or `alwaysApply: true` |
| `.product/commands/*.md` | Team `/commands`; `$ARGUMENTS` is replaced with what you type after the command |
| `.product/mcp.json` | MCP servers: `{ "mcpServers": { "name": { "command": "npx", "args": [...] } } }` or `{ "url": "https://…" }` |

**Product AI: MCP Servers** shows which servers are connected and how many tools each has.

## Codebase search

The index builds automatically. Its file count shows in the status bar; click it to rebuild. Agents use it to find code by description. For meaning-based search, set `productAi.index.embeddings` to `{ "provider": "openai" }`, `{ "provider": "gemini" }` or `{ "provider": "ollama", "model": "nomic-embed-text" }`.

## Terminal agent

In Product's terminal:

```
product-agent                         # interactive: / commands, @files, !shell
product-agent -p "fix the failing test" --yes
product-agent key anthropic           # or set ANTHROPIC_API_KEY
```
