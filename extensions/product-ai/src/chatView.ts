/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { Agent, AgentMode } from './agent';
import { ChangeTracker } from './changes';
import { Config, modelKey } from './config';
import { PROVIDER_LABELS, ProviderError } from './providers';

export class ChatViewProvider implements vscode.WebviewViewProvider {
	static readonly viewId = 'productAi.chat';

	private view?: vscode.WebviewView;
	private abort?: AbortController;
	private readonly approvals = new Map<string, (ok: boolean) => void>();
	private turnCounter = 0;

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly config: Config,
		private readonly tracker: ChangeTracker,
		private readonly agent: Agent,
	) {
		tracker.onDidChangeState(() => this.pushChanges());
		vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('productAi')) { this.pushState(); } });
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		view.webview.options = { enableScripts: true, localResourceRoots: [media] };
		view.webview.html = this.html(view.webview, media);
		view.webview.onDidReceiveMessage(m => this.onMessage(m));
		view.onDidDispose(() => { this.view = undefined; });
	}

	// ---- public commands --------------------------------------------------

	async focus(prefill?: string): Promise<void> {
		await vscode.commands.executeCommand(`${ChatViewProvider.viewId}.focus`);
		if (prefill) { this.post({ type: 'insertText', text: prefill }); }
		this.post({ type: 'focusInput' });
	}

	newChat(): void {
		this.stop();
		this.agent.reset();
		this.post({ type: 'cleared' });
	}

	// ---- messages ---------------------------------------------------------

	private post(msg: any): void {
		this.view?.webview.postMessage(msg);
	}

	private async onMessage(m: any): Promise<void> {
		switch (m.type) {
			case 'ready': await this.pushState(); await this.pushChanges(); break;
			case 'send': await this.send(String(m.text ?? ''), m.mode === 'ask' ? 'ask' : 'agent'); break;
			case 'stop': this.stop(); break;
			case 'newChat': this.newChat(); break;
			case 'selectModel': await this.config.selectModel(m.key); await this.pushState(); break;
			case 'setKey': await this.config.promptForApiKey(this.config.selectedModel?.provider); await this.pushState(); break;
			case 'manageModels': await vscode.commands.executeCommand('workbench.action.openSettings', 'productAi.models'); break;
			case 'accept': this.tracker.accept(m.uri ? vscode.Uri.parse(m.uri) : undefined); break;
			case 'reject': await this.tracker.reject(m.uri ? vscode.Uri.parse(m.uri) : undefined); break;
			case 'diff': await this.tracker.openDiff(vscode.Uri.parse(m.uri)); break;
			case 'open': await vscode.window.showTextDocument(vscode.Uri.parse(m.uri), { preview: true }); break;
			case 'restore': await this.restore(m.turnId); break;
			case 'approve': this.approvals.get(m.id)?.(!!m.ok); this.approvals.delete(m.id); break;
		}
	}

	private async pushState(): Promise<void> {
		const selected = this.config.selectedModel;
		this.post({
			type: 'state',
			models: this.config.models.map(mm => ({ key: modelKey(mm), label: mm.label || mm.id, provider: PROVIDER_LABELS[mm.provider] })),
			selected: selected ? modelKey(selected) : undefined,
			hasKey: selected ? await this.config.hasKeyFor(selected) : false,
			busy: !!this.abort,
		});
	}

	private async pushChanges(): Promise<void> {
		const files = await this.tracker.listPending();
		this.post({ type: 'changes', files: files.map(f => ({ ...f, uri: f.uri.toString() })) });
	}

	private stop(): void {
		this.abort?.abort();
		for (const resolve of this.approvals.values()) { resolve(false); }
		this.approvals.clear();
	}

	private async restore(turnId: string): Promise<void> {
		if (this.abort) { this.stop(); }
		const res = await this.agent.restoreTo(turnId);
		if (!res) { return; }
		this.post({ type: 'restored', turnId, text: res.text, files: res.filesRestored });
		await this.pushChanges();
	}

	private async send(text: string, mode: AgentMode): Promise<void> {
		if (!text.trim() || this.abort) { return; }
		const model = this.config.selectedModel;
		if (!model) {
			this.post({ type: 'error', message: 'No models configured. Add one in Settings → Product AI → Models.' });
			return;
		}
		if (!(await this.config.hasKeyFor(model))) {
			this.post({ type: 'error', message: `Add your ${PROVIDER_LABELS[model.provider]} API key to use ${model.label || model.id}.`, needsKey: true });
			return;
		}

		const turnId = `t${++this.turnCounter}_${Date.now()}`;
		this.abort = new AbortController();
		const signal = this.abort.signal;
		this.post({ type: 'userMessage', turnId, text });
		await this.pushState();

		try {
			await this.agent.run(turnId, text, mode, model, {
				assistantStart: () => this.post({ type: 'assistantStart' }),
				text: delta => this.post({ type: 'text', delta }),
				toolStart: (id, name, input) => this.post({ type: 'toolStart', id, name, label: describeTool(name, input) }),
				toolEnd: (id, ok, summary) => this.post({ type: 'toolEnd', id, ok, summary }),
				approveCommand: (id, command) => new Promise<boolean>(resolve => {
					if (signal.aborted) { resolve(false); return; }
					this.approvals.set(id, resolve);
					this.post({ type: 'approval', id, command });
				}),
			}, signal);
		} catch (e: any) {
			if (e?.name !== 'AbortError' && !signal.aborted) {
				const needsKey = e instanceof ProviderError && (e.status === 401 || e.status === 403);
				this.post({ type: 'error', message: e?.message ?? String(e), needsKey });
			}
		} finally {
			this.abort = undefined;
			this.post({ type: 'done', stopped: signal.aborted, turnId, hasChanges: this.tracker.hasCheckpointChanges(turnId) });
			await this.pushState();
			await this.pushChanges();
		}
	}

	// ---- html -------------------------------------------------------------

	private html(webview: vscode.Webview, media: vscode.Uri): string {
		const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
		const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.css'));
		const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.js'));
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Product AI</title>
</head>
<body>
<div id="app">
	<div id="messages" aria-live="polite"></div>
	<div id="changes" hidden></div>
	<div id="composer">
		<textarea id="input" rows="3" placeholder="Ask anything, or describe a change… (Enter to send, Shift+Enter for a new line)"></textarea>
		<div id="toolbar">
			<select id="mode" title="Mode">
				<option value="agent">Agent</option>
				<option value="ask">Ask</option>
			</select>
			<select id="model" title="Model"></select>
			<span class="spacer"></span>
			<button id="newChat" class="icon" title="New chat">＋</button>
			<button id="send" class="primary" title="Send (Enter)">Send</button>
			<button id="stop" class="danger" title="Stop" hidden>Stop</button>
		</div>
	</div>
</div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
	}
}

function describeTool(name: string, input: any): string {
	const p = input?.path ?? '';
	switch (name) {
		case 'list_dir': return `Listed ${p || '.'}`;
		case 'read_file': return `Read ${p}`;
		case 'find_files': return `Found files ${input?.glob ?? ''}`;
		case 'search_text': return `Searched "${input?.pattern ?? ''}"`;
		case 'edit_file': return `Edited ${p}`;
		case 'write_file': return `Wrote ${p}`;
		case 'delete_file': return `Deleted ${p}`;
		case 'run_command': return `Ran ${input?.command ?? ''}`;
		default: return name;
	}
}
