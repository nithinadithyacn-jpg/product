/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Product AI settings page: keys, models, Tab, codebase index, agent behaviour and MCP in one place.

import * as vscode from 'vscode';
import { Config, modelKey } from './config';
import { ModelInfo, PROVIDER_LABELS, ProviderKind, providerNeedsKey } from './providers';
import { webviewHtml } from './chatView';
import type { CodebaseIndex } from './codebaseIndex';
import type { McpManager } from './mcp';

const PROVIDERS: ProviderKind[] = ['anthropic', 'openai', 'gemini', 'mistral', 'openrouter', 'ollama', 'custom'];

export class SettingsPanel implements vscode.Disposable {
	private panel?: vscode.WebviewPanel;
	private readonly subs: vscode.Disposable[] = [];

	constructor(private readonly extensionUri: vscode.Uri, private readonly config: Config, private readonly index: CodebaseIndex, private readonly mcp: McpManager) {
		this.subs.push(vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('productAi')) { this.push(); } }));
	}

	dispose(): void {
		this.panel?.dispose();
		this.subs.forEach(s => s.dispose());
	}

	open(): void {
		if (this.panel) { this.panel.reveal(); return; }
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		this.panel = vscode.window.createWebviewPanel('productAi.settings', 'Product AI Settings', vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [media] });
		this.panel.iconPath = new vscode.ThemeIcon('settings-gear');
		this.panel.webview.html = webviewHtml(this.panel.webview, media, 'settings.js', 'settings.css', '<main id="root"></main>', 'Product AI Settings');
		this.panel.webview.onDidReceiveMessage(m => this.onMessage(m));
		this.panel.onDidDispose(() => { this.panel = undefined; });
	}

	private cfg(): vscode.WorkspaceConfiguration {
		return vscode.workspace.getConfiguration('productAi');
	}

	private async push(): Promise<void> {
		if (!this.panel) { return; }
		const keys: Record<string, boolean> = {};
		for (const p of PROVIDERS) { keys[p] = !providerNeedsKey(p) || !!(await this.config.getApiKey(p)); }
		const c = this.cfg();
		const selected = this.config.selectedModel;
		this.panel.webview.postMessage({
			type: 'state',
			providers: PROVIDERS.map(p => ({ id: p, label: PROVIDER_LABELS[p], needsKey: providerNeedsKey(p), hasKey: keys[p] })),
			models: this.config.models.map(m => ({ ...m, key: modelKey(m) })),
			selected: selected ? modelKey(selected) : undefined,
			tab: { enabled: c.get('tab.enabled', true), model: c.get('tab.model', { provider: 'auto' }) },
			embeddings: c.get('index.embeddings', { provider: 'off' }),
			index: this.index.stats,
			agent: { autoRunCommands: c.get('autoRunCommands', false), mcpAutoApprove: c.get('mcp.autoApprove', false), maxAgentSteps: c.get('maxAgentSteps', 40), rules: c.get('rules', '') },
			mcp: this.mcp.summary(),
			version: vscode.extensions.getExtension('product.product-ai')?.packageJSON?.version ?? '',
		});
	}

	private async update(key: string, value: unknown): Promise<void> {
		await this.cfg().update(key, value, vscode.ConfigurationTarget.Global);
	}

	private async onMessage(m: any): Promise<void> {
		switch (m.type) {
			case 'ready': break;
			case 'setKey': await this.config.promptForApiKey(m.provider); break;
			case 'removeKey': await this.config.removeApiKey(m.provider); break;
			case 'selectModel': await this.config.selectModel(m.key); break;
			case 'addModel': {
				const model: ModelInfo = { id: String(m.model.id).trim(), label: String(m.model.label || m.model.id).trim(), provider: m.model.provider };
				if (m.model.baseUrl) { model.baseUrl = String(m.model.baseUrl).trim(); }
				if (!model.id) { return; }
				await this.update('models', [...this.config.models.filter(x => modelKey(x) !== modelKey(model)), model]);
				break;
			}
			case 'removeModel': await this.update('models', this.config.models.filter(x => modelKey(x) !== m.key)); break;
			case 'moveModel': {
				const list = [...this.config.models];
				const i = list.findIndex(x => modelKey(x) === m.key);
				const j = i + (m.dir < 0 ? -1 : 1);
				if (i < 0 || j < 0 || j >= list.length) { return; }
				[list[i], list[j]] = [list[j], list[i]];
				await this.update('models', list);
				break;
			}
			case 'set': await this.update(m.key, m.value); break;
			case 'rebuildIndex': await vscode.commands.executeCommand('productAi.index.rebuild'); break;
			case 'mcp': await vscode.commands.executeCommand('productAi.mcp.show'); break;
			case 'mcpRestart': await this.mcp.reload(); break;
			case 'openJson': await vscode.commands.executeCommand('workbench.action.openSettingsJson'); break;
		}
		await this.push();
	}
}
