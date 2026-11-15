/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ChangeTracker, ORIGINAL_SCHEME } from './changes';
import { ChatViewProvider } from './chatView';
import { AgentsViewProvider } from './agentsView';
import { Config } from './config';
import { InlineEditController } from './inlineEdit';
import { SessionStore } from './sessions';
import { CodebaseIndex } from './codebaseIndex';
import { McpManager } from './mcp';
import { TabCompletionProvider } from './tab';
import { describePicked, ProductBrowser } from './browser';
import { AgentsWindow } from './agentsWindow';
import { SettingsPanel } from './settingsPanel';

const LAYOUT_KEY = 'productAi.layoutApplied.v2';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const config = new Config(context);
	const tracker = new ChangeTracker();
	const index = new CodebaseIndex(config, vscode.Uri.joinPath(context.globalStorageUri, 'index').fsPath);
	const mcp = new McpManager();
	const browser = new ProductBrowser(context.extensionUri);
	const store = new SessionStore(context, config, tracker, { index, mcp, browser });
	await store.load();
	const chat = new ChatViewProvider(context.extensionUri, config, tracker, store);
	const agents = new AgentsViewProvider(context.extensionUri, store);
	const inline = new InlineEditController(config);
	const agentsWindow = new AgentsWindow(context.extensionUri, chat, agents);
	const settings = new SettingsPanel(context.extensionUri, config, index, mcp);

	context.subscriptions.push(
		inline,
		agentsWindow,
		settings,
		store,
		index,
		mcp,
		browser,
		new TabCompletionProvider(config),
		vscode.workspace.registerTextDocumentContentProvider(ORIGINAL_SCHEME, tracker),
		vscode.window.registerWebviewViewProvider(ChatViewProvider.viewId, chat, { webviewOptions: { retainContextWhenHidden: true } }),
		vscode.window.registerWebviewViewProvider(AgentsViewProvider.viewId, agents, { webviewOptions: { retainContextWhenHidden: true } }),

		vscode.commands.registerCommand('productAi.openChat', () => {
			const ed = vscode.window.activeTextEditor;
			let prefill: string | undefined;
			if (ed && !ed.selection.isEmpty && ed.document.uri.scheme === 'file') {
				prefill = `@${vscode.workspace.asRelativePath(ed.document.uri)} (lines ${ed.selection.start.line + 1}-${ed.selection.end.line + 1}) `;
			}
			return chat.focus(prefill);
		}),
		vscode.commands.registerCommand('productAi.newChat', () => { store.create(); return chat.focus(); }),
		vscode.commands.registerCommand('productAi.setApiKey', () => config.promptForApiKey()),
		vscode.commands.registerCommand('productAi.agentsWindow', () => agentsWindow.toggle()),
		vscode.commands.registerCommand('productAi.settings', () => settings.open()),
		// Programmatic entry point (automation, tests): runs a task in a new agent session and resolves when it finishes.
		vscode.commands.registerCommand('productAi.runTask', async (args: { prompt: string; mode?: 'agent' | 'plan' | 'ask'; newSession?: boolean }) => {
			const s = args?.newSession === false ? store.current : store.create();
			await store.send(s.id, String(args?.prompt ?? ''), args?.mode ?? 'agent');
			const err = [...s.events].reverse().find(e => e.type === 'error');
			return { sessionId: s.id, status: store.status(s), events: s.events.length, error: err?.message, files: [...s.files.values()] };
		}),
		vscode.commands.registerCommand('productAi.inlineEdit', () => inline.run()),
		vscode.commands.registerCommand('productAi.inlineEdit.accept', () => inline.accept()),
		vscode.commands.registerCommand('productAi.inlineEdit.reject', () => inline.reject()),
		vscode.commands.registerCommand('productAi.acceptAll', () => tracker.accept()),
		vscode.commands.registerCommand('productAi.rejectAll', () => tracker.reject()),
		vscode.commands.registerCommand('productAi.openBrowser', async (url?: string) => {
			const target = url ?? await vscode.window.showInputBox({ title: 'Open in Product Browser', value: browser.currentUrl ?? 'http://localhost:3000', prompt: 'Local dev server URL (Design mode and console capture work for localhost)' });
			if (target) { await browser.open(target); }
		}),
	);

	browser.setPickHandler(el => { chat.focus(describePicked(el)); });

	installCli(context);

	// Warm up the codebase index and MCP servers in the background.
	setTimeout(() => { index.ensure(); mcp.ensure(); }, 4000);

	// First run: open the Agents view so Product starts in its agent layout.
	if (!context.globalState.get<boolean>(LAYOUT_KEY)) {
		await context.globalState.update(LAYOUT_KEY, true);
		setTimeout(() => { vscode.commands.executeCommand('workbench.view.extension.productAi').then(undefined, () => undefined); }, 500);
	}
}

export function deactivate(): void { }

/**
 * Makes `product-agent` available in Product's integrated terminal: a small launcher runs the bundled
 * CLI with Product's own runtime (ELECTRON_RUN_AS_NODE), so no separate Node install is needed.
 */
function installCli(context: vscode.ExtensionContext): void {
	try {
		const script = vscode.Uri.joinPath(context.extensionUri, 'dist', 'product-agent.js').fsPath;
		if (!fs.existsSync(script)) { return; }
		const binDir = path.join(context.globalStorageUri.fsPath, 'bin');
		fs.mkdirSync(binDir, { recursive: true });
		const exe = process.execPath;
		if (process.platform === 'win32') {
			fs.writeFileSync(path.join(binDir, 'product-agent.cmd'), `@echo off\r\nsetlocal\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${exe}" "${script}" %*\r\n`);
		} else {
			const sh = path.join(binDir, 'product-agent');
			fs.writeFileSync(sh, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${exe}" "${script}" "$@"\n`);
			fs.chmodSync(sh, 0o755);
		}
		context.environmentVariableCollection.description = 'Adds the product-agent command';
		context.environmentVariableCollection.prepend('PATH', binDir + path.delimiter);
	} catch { /* optional convenience */ }
}
