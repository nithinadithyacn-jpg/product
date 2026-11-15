/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Agents Window: a full-width, agent-first layout in the editor area.
// Left: every agent session. Centre: the conversation. Files, diffs and Product Browser open beside it.

import * as vscode from 'vscode';
import { AgentsViewProvider } from './agentsView';
import { ChatViewProvider, nonce } from './chatView';

export class AgentsWindow implements vscode.Disposable {
	private panel?: vscode.WebviewPanel;
	private subs: vscode.Disposable[] = [];

	constructor(private readonly extensionUri: vscode.Uri, private readonly chat: ChatViewProvider, private readonly agents: AgentsViewProvider) { }

	dispose(): void {
		this.panel?.dispose();
	}

	async toggle(): Promise<void> {
		if (this.panel) { this.panel.dispose(); return; }
		await this.open();
	}

	async open(): Promise<void> {
		if (this.panel) { this.panel.reveal(); return; }
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		const panel = vscode.window.createWebviewPanel('productAi.agentsWindow', 'Agents', { viewColumn: vscode.ViewColumn.One }, {
			enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media],
		});
		panel.iconPath = vscode.Uri.joinPath(media, 'sparkle.svg');
		this.panel = panel;
		const w = panel.webview;
		const u = (f: string) => w.asWebviewUri(vscode.Uri.joinPath(media, f));
		const n = nonce();
		w.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${w.cspSource}; script-src 'nonce-${n}'; img-src ${w.cspSource} data:; font-src ${w.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${u('base.css')}">
<link rel="stylesheet" href="${u('agents.css')}">
<link rel="stylesheet" href="${u('chat.css')}">
<link rel="stylesheet" href="${u('window.css')}">
<title>Agents</title>
</head>
<body class="agents-window">
<aside id="side">
	<div class="side-head"><span>Agents</span><button id="newAgent" class="btn primary" title="New agent (Ctrl+Shift+L)">New agent</button></div>
	<div id="search"><input id="q" type="text" placeholder="Search agents" spellcheck="false"></div>
	<div id="list"></div>
</aside>
<section id="app">
	<header id="header"><span id="title"></span><span id="status"></span></header>
	<div id="worktree" hidden></div>
	<main id="messages" aria-live="polite"></main>
	<section id="changes" hidden></section>
	<footer id="composer">
		<div class="box">
			<div id="mentions" class="menu" hidden></div>
			<div id="attachments" hidden></div>
			<textarea id="input" rows="2" placeholder="Describe a task, ask a question, or type @ to add a file"></textarea>
			<div class="row">
				<div class="pill" id="modePill" title="Mode"><span class="ico" id="modeIco"></span><select id="mode"><option value="agent">Agent</option><option value="plan">Plan</option><option value="ask">Ask</option></select><span class="caret"></span></div>
				<div class="pill ghost" title="Model"><select id="model"></select><span class="caret"></span></div>
				<div class="pill ghost" id="wherePill" title="Where the agent works" hidden><select id="where"><option value="local">Local</option><option value="worktree">Worktree</option><option value="best">Best of N…</option></select><span class="caret"></span></div>
				<span class="spacer"></span>
				<button id="send" class="round" title="Send (Enter)" aria-label="Send"></button>
				<button id="stop" class="round stop" title="Stop" aria-label="Stop" hidden></button>
			</div>
		</div>
	</footer>
</section>
<script nonce="${n}">document.getElementById('newAgent').addEventListener('click', () => (window.__productApi || (window.__productApi = acquireVsCodeApi())).postMessage({ type: 'new' }));</script>
<script nonce="${n}" src="${u('agents.js')}"></script>
<script nonce="${n}" src="${u('chat.js')}"></script>
</body>
</html>`;
		this.subs = [this.chat.attach(w), this.agents.attach(w)];
		panel.onDidDispose(() => {
			this.subs.forEach(s => s.dispose());
			this.subs = [];
			this.panel = undefined;
			vscode.commands.executeCommand('setContext', 'productAi.agentsWindowOpen', false);
		});
		vscode.commands.executeCommand('setContext', 'productAi.agentsWindowOpen', true);
		// Give the conversation the room: hide the side bar while the Agents Window is in front.
		await vscode.commands.executeCommand('workbench.action.closeSidebar');
	}
}
