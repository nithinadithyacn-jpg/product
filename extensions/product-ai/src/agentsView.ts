/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { SessionStore } from './sessions';
import { webviewHtml } from './chatView';

export class AgentsViewProvider implements vscode.WebviewViewProvider {
	static readonly viewId = 'productAi.sessions';
	private readonly webviews = new Set<vscode.Webview>();

	constructor(private readonly extensionUri: vscode.Uri, private readonly store: SessionStore) {
		store.onDidChangeList(() => this.push());
		store.onDidChangeCurrent(() => this.push());
		// Refresh relative times.
		setInterval(() => this.push(), 60_000);
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		view.webview.options = { enableScripts: true, localResourceRoots: [media] };
		view.webview.html = webviewHtml(view.webview, media, 'agents.js', 'agents.css', `
<div id="app">
	<div id="search"><input id="q" type="text" placeholder="Search agents" spellcheck="false"></div>
	<div id="list"></div>
</div>`, 'Agents');
		const sub = this.attach(view.webview);
		view.onDidChangeVisibility(() => { if (view.visible) { this.push(); } });
		view.onDidDispose(() => sub.dispose());
	}

	attach(webview: vscode.Webview): vscode.Disposable {
		this.webviews.add(webview);
		const sub = webview.onDidReceiveMessage(m => this.onMessage(m));
		return { dispose: () => { this.webviews.delete(webview); sub.dispose(); } };
	}

	private onMessage(m: any): void {
		switch (m.type) {
			case 'ready': this.push(); break;
			case 'select': this.store.select(m.id); vscode.commands.executeCommand('productAi.chat.focus'); break;
			case 'new': vscode.commands.executeCommand('productAi.newChat'); break;
			case 'delete': this.store.delete(m.id); break;
			case 'rename':
				vscode.window.showInputBox({ title: 'Rename agent', value: m.title }).then(t => { if (t) { this.store.rename(m.id, t); } });
				break;
		}
	}

	private push(): void {
		if (!this.webviews.size) { return; }
		const current = this.store.current;
		const msg = {
			type: 'sessions',
			current: current.id,
			now: Date.now(),
			items: this.store.list().filter(s => s.events.length || s === current).map(s => ({
				id: s.id,
				title: s.events.length ? s.title : 'New agent',
				status: this.store.status(s),
				updatedAt: s.updatedAt,
				preview: s.running ? 'Working…' : s.preview,
				worktree: s.worktree ? (s.worktree.applied ? 'applied' : 'open') : s.isolated ? 'pending' : undefined,
				...s.totals,
			})),
		};
		for (const w of this.webviews) { w.postMessage(msg); }
	}
}
