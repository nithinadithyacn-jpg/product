/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { ChangeTracker } from './changes';
import { Config, modelKey } from './config';
import { PROVIDER_LABELS } from './providers';
import { SessionStore } from './sessions';
import { DEFAULT_EXCLUDES_GLOB, Mode } from './tools';
import { expandCommand, listCommands } from './commands';

export function nonce(): string {
	return Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
}

export function webviewHtml(webview: vscode.Webview, media: vscode.Uri, script: string, style: string, body: string, title: string): string {
	const n = nonce();
	const css = webview.asWebviewUri(vscode.Uri.joinPath(media, style));
	const base = webview.asWebviewUri(vscode.Uri.joinPath(media, 'base.css'));
	const js = webview.asWebviewUri(vscode.Uri.joinPath(media, script));
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${n}'; img-src ${webview.cspSource} data:; font-src ${webview.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${base}">
<link rel="stylesheet" href="${css}">
<title>${title}</title>
</head>
<body>
${body}
<script nonce="${n}" src="${js}"></script>
</body>
</html>`;
}

export class ChatViewProvider implements vscode.WebviewViewProvider {
	static readonly viewId = 'productAi.chat';

	private readonly webviews = new Set<vscode.Webview>();
	private isGitRepo: boolean | undefined;
	private fileCache: { at: number; items: string[] } | undefined;

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly config: Config,
		private readonly tracker: ChangeTracker,
		private readonly store: SessionStore,
	) {
		tracker.onDidChangeState(() => this.pushChanges());
		store.onEvent(({ session, event }) => { if (session === this.store.current) { this.post({ type: 'event', event }); } });
		store.onDidChangeCurrent(() => this.loadCurrent());
		store.onDidChangeList(() => this.pushHeader());
		vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('productAi')) { this.pushState(); } });
		vscode.workspace.onDidCreateFiles(() => { this.fileCache = undefined; });
		vscode.workspace.onDidDeleteFiles(() => { this.fileCache = undefined; });
		const root = vscode.workspace.workspaceFolders?.[0]?.uri;
		if (root?.scheme === 'file') { import('./git').then(g => g.repoRoot(root.fsPath)).then(r => { this.isGitRepo = !!r; this.pushHeader(); }); }
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		view.webview.options = { enableScripts: true, localResourceRoots: [media] };
		view.webview.html = webviewHtml(view.webview, media, 'chat.js', 'chat.css', `
<div id="app">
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
				<div class="pill" id="modePill" title="Mode">
					<span class="ico" id="modeIco"></span><select id="mode">
						<option value="agent">Agent</option>
						<option value="plan">Plan</option>
						<option value="ask">Ask</option>
					</select><span class="caret"></span>
				</div>
				<div class="pill ghost" title="Model"><select id="model"></select><span class="caret"></span></div>
				<div class="pill ghost" id="wherePill" title="Where the agent works" hidden><select id="where">
					<option value="local">Local</option>
					<option value="worktree">Worktree</option>
					<option value="best">Best of N…</option>
				</select><span class="caret"></span></div>
				<span class="spacer"></span>
				<button id="send" class="round" title="Send (Enter)" aria-label="Send"></button>
				<button id="stop" class="round stop" title="Stop" aria-label="Stop" hidden></button>
			</div>
		</div>
	</footer>
</div>`, 'Product AI');
		const sub = this.attach(view.webview);
		view.onDidDispose(() => sub.dispose());
	}

	/** Connects a webview that runs chat.js (the side bar view or the Agents Window). */
	attach(webview: vscode.Webview): vscode.Disposable {
		this.webviews.add(webview);
		const sub = webview.onDidReceiveMessage(m => this.onMessage(m));
		return { dispose: () => { this.webviews.delete(webview); sub.dispose(); } };
	}

	async focus(prefill?: string): Promise<void> {
		await vscode.commands.executeCommand(`${ChatViewProvider.viewId}.focus`);
		if (prefill) { this.post({ type: 'insertText', text: prefill }); }
		this.post({ type: 'focusInput' });
	}

	private post(msg: any): void {
		for (const w of this.webviews) { w.postMessage(msg); }
	}

	private async onMessage(m: any): Promise<void> {
		const s = this.store.current;
		switch (m.type) {
			case 'ready': await this.pushState(); this.loadCurrent(); await this.pushChanges(); break;
			case 'send': {
				const text = String(m.text ?? '');
				let mode: Mode = ['agent', 'plan', 'ask'].includes(m.mode) ? m.mode : 'agent';
				const cmd = await expandCommand(text);
				if (cmd?.mode) { mode = cmd.mode; this.post({ type: 'setMode', mode }); }
				if (m.where === 'best') {
					const picks = await vscode.window.showQuickPick(this.config.models.map(mm => ({ label: mm.label || mm.id, description: PROVIDER_LABELS[mm.provider], key: modelKey(mm), picked: modelKey(mm) === (this.config.selectedModel && modelKey(this.config.selectedModel)) })), { canPickMany: true, title: 'Best of N: run this task with each model in its own worktree' });
					if (!picks?.length) { break; }
					this.post({ type: 'clearInput' });
					await this.store.bestOfN(text, mode, picks.map(p => p.key), cmd?.modelText);
					break;
				}
				if (m.where === 'worktree' && !s.events.length) { await this.store.setIsolated(s.id, true); }
				const images = Array.isArray(m.images) ? m.images.filter((i: any) => i && /^image\/(png|jpeg|gif|webp)$/.test(i.mediaType) && typeof i.data === 'string').slice(0, 6) : undefined;
				await this.store.send(s.id, text, mode, cmd?.modelText, images);
				break;
			}
			case 'commands': this.post({ type: 'commands', items: (await listCommands()).map(c => ({ name: c.name, description: c.description, custom: !!c.custom })) }); break;
			case 'stop': this.store.stop(s.id); break;
			case 'approve': this.store.answerApproval(s.id, m.id, !!m.ok); break;
			case 'answer': this.store.answerQuestions(s.id, m.id, String(m.text ?? '')); break;
			case 'buildPlan': {
				const rel = vscode.workspace.asRelativePath(vscode.Uri.parse(m.uri));
				this.post({ type: 'setMode', mode: 'agent' });
				await this.store.send(s.id, `Implement the plan in @${rel}. Work through the tasks in order and tick each "- [ ]" box in the plan file as you finish it.`, 'agent');
				break;
			}
			case 'restore': {
				const res = await this.store.restore(s.id, m.turnId);
				if (res) { this.loadCurrent(); this.post({ type: 'restored', text: res.text, files: res.files }); }
				break;
			}
			case 'selectModel': await this.config.selectModel(m.key); await this.pushState(); break;
			case 'setKey': await this.config.promptForApiKey(this.config.selectedModel?.provider); await this.pushState(); break;
			case 'manageModels': await vscode.commands.executeCommand('workbench.action.openSettings', 'productAi.models'); break;
			case 'accept': this.tracker.accept(m.uri ? vscode.Uri.parse(m.uri) : undefined); break;
			case 'reject': await this.tracker.reject(m.uri ? vscode.Uri.parse(m.uri) : undefined); break;
			case 'diff': await this.openFileOrDiff(vscode.Uri.parse(m.uri)); break;
			case 'open': await vscode.window.showTextDocument(vscode.Uri.parse(m.uri), { preview: true }); break;
			case 'openPlan': await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.parse(m.uri)); break;
			case 'files': this.post({ type: 'files', query: m.query, items: await this.searchFiles(String(m.query ?? '')) }); break;
			case 'openBrowser': await vscode.commands.executeCommand('productAi.openBrowser'); break;
			case 'applyWorktree': await this.store.applyWorktree(s.id); break;
			case 'discardWorktree': {
				const ok = await vscode.window.showWarningMessage(s.worktree?.applied ? 'Remove this worktree folder? Its branch is kept.' : 'Discard this agent\'s worktree and all its changes?', { modal: true }, 'Discard');
				if (ok) { await this.store.discardWorktree(s.id); }
				break;
			}
			case 'openWorktree': if (s.worktree) { await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(s.worktree.path), { forceNewWindow: true }); } break;
			case 'diffWorktree': if (s.worktree) { await vscode.commands.executeCommand('git.openRepository', s.worktree.path).then(undefined, () => undefined); await vscode.commands.executeCommand('workbench.view.scm'); } break;
		}
	}

	private async openFileOrDiff(uri: vscode.Uri): Promise<void> {
		if (this.tracker.isPending(uri)) { await this.tracker.openDiff(uri); }
		else { await vscode.window.showTextDocument(uri, { preview: true }).then(undefined, () => undefined); }
	}

	private loadCurrent(): void {
		const s = this.store.current;
		this.post({ type: 'load', sessionId: s.id, events: s.events, running: s.running });
		this.pushHeader();
	}

	private pushHeader(): void {
		const s = this.store.current;
		this.post({
			type: 'header', title: s.events.length ? s.title : '', status: this.store.status(s), running: s.running,
			worktree: s.worktree ? { branch: s.worktree.branch, applied: !!s.worktree.applied } : undefined,
			isolated: s.isolated, canWorktree: !!this.isGitRepo, empty: !s.events.length,
			model: s.modelKey ? this.config.models.find(mm => modelKey(mm) === s.modelKey)?.label : undefined,
		});
	}

	private async pushState(): Promise<void> {
		const selected = this.config.selectedModel;
		this.post({
			type: 'state',
			models: this.config.models.map(mm => ({ key: modelKey(mm), label: mm.label || mm.id, provider: PROVIDER_LABELS[mm.provider] })),
			selected: selected ? modelKey(selected) : undefined,
			hasKey: selected ? await this.config.hasKeyFor(selected) : false,
		});
	}

	private async pushChanges(): Promise<void> {
		const files = await this.tracker.listPending();
		this.post({ type: 'changes', files: files.map(f => ({ ...f, uri: f.uri.toString() })) });
	}

	private async searchFiles(query: string): Promise<{ rel: string }[]> {
		if (!this.fileCache || Date.now() - this.fileCache.at > 30_000) {
			const uris = await vscode.workspace.findFiles('**/*', DEFAULT_EXCLUDES_GLOB, 8000);
			this.fileCache = { at: Date.now(), items: uris.map(u => vscode.workspace.asRelativePath(u)).sort() };
		}
		return rankFiles(this.fileCache.items, query);
	}
}

export function rankFiles(items: string[], query: string): { rel: string }[] {
	const q = query.toLowerCase();
	const scored: { rel: string; score: number }[] = [];
	for (const rel of items) {
		const lower = rel.toLowerCase();
		const base = lower.slice(lower.lastIndexOf('/') + 1);
		let score = -1;
		if (!q) { score = 1; }
		else if (base.startsWith(q)) { score = 4; }
		else if (base.includes(q)) { score = 3; }
		else if (lower.includes(q)) { score = 2; }
		else if (fuzzy(q, lower)) { score = 1; }
		if (score > 0) { scored.push({ rel, score: score * 1000 - rel.length }); }
	}
	scored.sort((a, b) => b.score - a.score);
	return scored.slice(0, 12).map(x => ({ rel: x.rel }));
}

function fuzzy(q: string, s: string): boolean {
	let i = 0;
	for (const ch of s) { if (ch === q[i]) { i++; if (i === q.length) { return true; } } }
	return false;
}
