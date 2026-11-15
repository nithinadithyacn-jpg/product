# Product

Product is an AI-native code editor built on the open-source VS Code codebase (Code - OSS).

## Status

**Phase 0: foundation (current)**
- Forked from VS Code `1.146.0` (Code - OSS, MIT licence)
- Rebranded as Product: name, app IDs, data folders, Windows installer IDs and icon
- Uses the Open VSX extension marketplace instead of Microsoft's
- Microsoft voice and webview CDN endpoints removed
- Windows x64 installer built by GitHub Actions

**Phase 1: Product AI (built-in extension `extensions/product-ai`)**
- Agent chat in the right sidebar (Ctrl+L): reads, searches, edits and creates files, runs commands with approval
- Agent and Ask modes; model picker for Claude, OpenAI, Gemini, Ollama, OpenRouter or any OpenAI-compatible endpoint
- Review bar: Accept / Reject / Diff per file or for all changes
- Checkpoints: restore files and conversation to before any message
- Ctrl+K inline edit with highlighted result; Ctrl+Enter accepts, Ctrl+Backspace rejects
- Project rules from `.product/rules.md` and `AGENTS.md`; personal rules in settings

**Phase 1.5: agent workspace (v0.2.0)**: graphite/white themes, Agents view with parallel sessions, Plan mode with questions, @ mentions, built-in browser.

Full roadmap: [docs/ROADMAP.md](docs/ROADMAP.md) · How to use everything: [docs/USER_GUIDE.md](docs/USER_GUIDE.md)

## Get the Windows installer

1. Go to the **Actions** tab, then **Build Product for Windows**, then **Run workflow**.
2. When the run finishes (about 1–2 hours), download the **Product-Windows-x64** artifact.
3. It contains `ProductUserSetup-x64-*.exe` (installer) and `Product-win32-x64.zip` (portable).

Pushing a tag such as `v0.1.0` also builds and attaches both files to a GitHub release.

## Develop locally (Windows)

Requirements: Git, Node (version in `.nvmrc`), pnpm (version in `package.json` → `packageManager`), Python 3.11, and Visual Studio 2022 Build Tools with "Desktop development with C++".

```powershell
node product-brand/brand.mjs
pnpm install
pnpm run watch            # keep running; compiles on change
.\scripts\code.bat        # launches Product in dev mode
```

## Branding

All branding lives in `product-brand/`:
- `brand.overrides.json`: name, IDs, marketplace and removed Microsoft endpoints
- `brand.mjs`: applies the overrides to `product.json` and `package.json`. Re-run it after every upstream VS Code update.
- `icon.svg`: source of the app icon (exported to `resources/win32/code.ico` and the PNGs)

## Updating from upstream VS Code

```bash
git remote add upstream https://github.com/microsoft/vscode.git
git fetch upstream tag <new-version> --no-tags
git merge <new-version> --allow-unrelated-histories   # first time only needs the flag
node product-brand/brand.mjs
```

## Licence

Product's own code is © Product. It is built on VS Code (Code - OSS), © Microsoft Corporation, under the MIT licence. See `LICENSE.txt` and `ThirdPartyNotices.txt`. Product is not affiliated with Microsoft or Cursor.
