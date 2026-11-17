/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Tab: inline ghost-text completions.
// Uses native fill-in-the-middle endpoints where available (Ollama, Mistral Codestral),
// otherwise prompts a fast chat model to produce the insertion.

import * as vscode from 'vscode';
import { Config } from './config';
import { DEFAULT_BASE_URLS, ModelInfo, ProviderKind, streamChat } from './providers';

const PREFIX_CHARS = 6000;
const SUFFIX_CHARS = 2000;
const DEBOUNCE_MS = 180;

interface TabModel extends ModelInfo { fim?: boolean }

export class TabCompletionProvider implements vscode.InlineCompletionItemProvider, vscode.Disposable {
	private readonly status: vscode.StatusBarItem;
	private readonly cache = new Map<string, string>();
	private lastError = '';
	private readonly disposables: vscode.Disposable[] = [];

	constructor(private readonly config: Config) {
		this.status = vscode.window.createStatusBarItem('productAi.tab', vscode.StatusBarAlignment.Right, 100);
		this.status.name = 'Product Tab';
		this.status.command = 'productAi.tab.menu';
		this.disposables.push(
			this.status,
			vscode.languages.registerInlineCompletionItemProvider([{ scheme: 'file' }, { scheme: 'untitled' }], this),
			vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('productAi.tab') || e.affectsConfiguration('productAi.models') || e.affectsConfiguration('editor.inlineSuggest')) { this.cache.clear(); this.updateStatus(); } }),
			vscode.commands.registerCommand('productAi.tab.menu', () => this.menu()),
			vscode.commands.registerCommand('productAi.tab.toggle', () => this.toggle()),
		);
		this.updateStatus();
	}

	dispose(): void {
		this.disposables.forEach(d => d.dispose());
	}

	private get enabled(): boolean {
		return vscode.workspace.getConfiguration('productAi.tab').get<boolean>('enabled', true);
	}

	/** Resolves the model to use for Tab, or undefined when none is usable. */
	async resolveModel(): Promise<TabModel | undefined> {
		const cfg = vscode.workspace.getConfiguration('productAi.tab').get<{ provider?: string; id?: string; baseUrl?: string }>('model') ?? {};
		if (cfg.provider && cfg.provider !== 'auto' && cfg.id) {
			const provider = cfg.provider as ProviderKind;
			const fim = provider === 'ollama' || (provider === 'mistral' && /codestral/i.test(cfg.id));
			const model = { id: cfg.id, label: cfg.id, provider, baseUrl: cfg.baseUrl, fim };
			return await this.config.hasKeyFor(model) ? model : undefined;
		}
		// Auto: prefer a fast model with a key, then any configured model the user can run.
		const candidates: TabModel[] = [
			{ id: 'codestral-latest', label: 'Codestral', provider: 'mistral', fim: true },
			{ id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', provider: 'anthropic' },
			{ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', provider: 'gemini' },
		];
		for (const c of candidates) {
			if (await this.config.getApiKey(c.provider)) { return c; }
		}
		const selected = this.config.selectedModel;
		const configured = selected ? [selected, ...this.config.models.filter(m => m !== selected)] : this.config.models;
		for (const model of configured) {
			if (await this.config.hasKeyFor(model)) {
				return { ...model, fim: model.provider === 'ollama' || (model.provider === 'mistral' && /codestral/i.test(model.id)) };
			}
		}
		return undefined;
	}

	private async updateStatus(): Promise<void> {
		const model = this.enabled ? await this.resolveModel() : undefined;
		const editorEnabled = vscode.workspace.getConfiguration('editor').get<boolean>('inlineSuggest.enabled', true);
		this.status.text = this.enabled && model && editorEnabled ? '$(sparkle) Tab' : '$(circle-slash) Tab';
		this.status.tooltip = !this.enabled ? 'Product Tab is off. Click to turn it on.'
			: !editorEnabled ? 'Editor inline suggestions are off. Enable editor.inlineSuggest.enabled to see Product Tab completions.'
			: model ? `Product Tab: ${model.label}${this.lastError ? `\nLast error: ${this.lastError}` : ''}`
				: 'Product Tab needs a model. Set a provider API key or choose a local Ollama model. Click to set up.';
		this.status.show();
	}

	private async toggle(): Promise<void> {
		await vscode.workspace.getConfiguration('productAi.tab').update('enabled', !this.enabled, vscode.ConfigurationTarget.Global);
		this.updateStatus();
	}

	private async menu(): Promise<void> {
		const model = await this.resolveModel();
		const pick = await vscode.window.showQuickPick([
			{ label: this.enabled ? '$(circle-slash) Turn Tab off' : '$(sparkle) Turn Tab on', id: 'toggle' },
			{ label: '$(settings-gear) Choose Tab model…', id: 'model', description: model ? model.label : 'none' },
			{ label: '$(key) Set API key…', id: 'key' },
		], { title: 'Product Tab' });
		if (pick?.id === 'toggle') { await this.toggle(); }
		if (pick?.id === 'key') { await this.config.promptForApiKey(); this.updateStatus(); }
		if (pick?.id === 'model') { await this.chooseModel(); }
	}

	private async chooseModel(): Promise<void> {
		const choices = [
			{ label: 'Auto', description: 'Use an available fast model or your configured model', model: { provider: 'auto' } },
			...this.config.models.map(m => ({ label: m.label, description: `${m.provider} · ${m.id}`, model: { provider: m.provider, id: m.id, baseUrl: m.baseUrl } })),
		];
		const pick = await vscode.window.showQuickPick(choices, { title: 'Choose Product Tab Model', placeHolder: 'Select a model for code predictions' });
		if (pick) {
			await vscode.workspace.getConfiguration('productAi.tab').update('model', pick.model, vscode.ConfigurationTarget.Global);
		}
	}

	async provideInlineCompletionItems(doc: vscode.TextDocument, pos: vscode.Position, ctx: vscode.InlineCompletionContext, token: vscode.CancellationToken)
		: Promise<vscode.InlineCompletionItem[] | undefined> {
		if (!this.enabled || !vscode.workspace.getConfiguration('editor').get<boolean>('inlineSuggest.enabled', true) || doc.getText().length > 1_000_000) { return; }
		const line = doc.lineAt(pos.line).text;
		const restOfLine = line.slice(pos.character);
		// Only complete at the end of a line or before closing characters.
		if (!/^[\s)\]}>;,'"`]*$/.test(restOfLine)) { return; }
		if (ctx.selectedCompletionInfo) { return; } // the suggest widget is open

		const offset = doc.offsetAt(pos);
		const text = doc.getText();
		const prefix = text.slice(Math.max(0, offset - PREFIX_CHARS), offset);
		const suffix = text.slice(offset, offset + SUFFIX_CHARS);
		if (!prefix.trim()) { return; }

		const key = `${doc.uri.toString()}|${prefix.slice(-400)}|${suffix.slice(0, 120)}`;
		let completion = this.cache.get(key);
		if (completion === undefined) {
			if (ctx.triggerKind === vscode.InlineCompletionTriggerKind.Automatic) {
				await new Promise(r => setTimeout(r, DEBOUNCE_MS));
				if (token.isCancellationRequested) { return; }
			}
			const model = await this.resolveModel();
			if (!model) { this.updateStatus(); return; }
			const ac = new AbortController();
			const sub = token.onCancellationRequested(() => ac.abort());
			try {
				completion = await this.complete(model, doc, prefix, suffix, ac.signal);
				this.lastError = '';
			} catch (e: any) {
				if (e?.name !== 'AbortError') { this.lastError = String(e?.message ?? e).slice(0, 200); this.updateStatus(); }
				return;
			} finally {
				sub.dispose();
			}
			if (token.isCancellationRequested) { return; }
			completion = cleanCompletion(completion, prefix, suffix);
			this.cache.set(key, completion);
			if (this.cache.size > 200) { this.cache.delete(this.cache.keys().next().value!); }
		}
		if (!completion) { return; }
		return [new vscode.InlineCompletionItem(completion, new vscode.Range(pos, pos))];
	}

	private async complete(model: TabModel, doc: vscode.TextDocument, prefix: string, suffix: string, signal: AbortSignal): Promise<string> {
		const apiKey = await this.config.getApiKey(model.provider);
		if (model.fim && model.provider === 'ollama') { return ollamaFim(model, prefix, suffix, signal); }
		if (model.fim && model.provider === 'mistral') { return mistralFim(model, apiKey, prefix, suffix, signal); }
		const rel = vscode.workspace.asRelativePath(doc.uri);
		const res = await streamChat({
			model, apiKey, signal, maxTokens: 200,
			system: [
				'You are a code completion engine inside an editor.',
				'Return ONLY the exact text to insert at <CURSOR>: no explanation, no Markdown fences, no repeated code from before or after the cursor.',
				'Prefer completing the current line, plus at most 6 more lines when a block is obviously being written.',
				'If nothing sensible should be inserted, return an empty response.',
			].join('\n'),
			messages: [{ role: 'user', content: `File: ${rel} (${doc.languageId})\n\n${prefix}<CURSOR>${suffix}` }],
		});
		return res.text;
	}
}

async function ollamaFim(model: TabModel, prefix: string, suffix: string, signal: AbortSignal): Promise<string> {
	const base = (model.baseUrl || DEFAULT_BASE_URLS.ollama).replace(/\/v1\/?$/, '').replace(/\/$/, '');
	const res = await fetch(`${base}/api/generate`, {
		method: 'POST', signal, headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ model: model.id, prompt: prefix, suffix, stream: false, options: { num_predict: 128, temperature: 0.1 } }),
	});
	if (!res.ok) { throw new Error(`Ollama ${res.status}: ${(await res.text()).slice(0, 200)}`); }
	return (await res.json() as any).response ?? '';
}

async function mistralFim(model: TabModel, apiKey: string | undefined, prefix: string, suffix: string, signal: AbortSignal): Promise<string> {
	const base = (model.baseUrl || DEFAULT_BASE_URLS.mistral).replace(/\/$/, '');
	const res = await fetch(`${base}/fim/completions`, {
		method: 'POST', signal,
		headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey ?? ''}` },
		body: JSON.stringify({ model: model.id, prompt: prefix, suffix, max_tokens: 128, temperature: 0.1 }),
	});
	if (!res.ok) { throw new Error(`Mistral ${res.status}: ${(await res.text()).slice(0, 200)}`); }
	const j = await res.json() as any;
	return j.choices?.[0]?.message?.content ?? j.choices?.[0]?.text ?? '';
}

/** Strips fences and any overlap with the text already before/after the cursor. */
export function cleanCompletion(raw: string, prefix: string, suffix: string): string {
	let s = raw ?? '';
	const fence = /^\s*```[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(s);
	if (fence) { s = fence[1]; }
	s = s.replace(/<\/?CURSOR>/g, '');
	// Drop a repeated copy of the current line's beginning.
	const lineStart = prefix.slice(prefix.lastIndexOf('\n') + 1);
	if (lineStart.trim() && s.startsWith(lineStart)) { s = s.slice(lineStart.length); }
	// Remove overlap with the suffix (model re-emitting what follows the cursor).
	const suf = suffix.replace(/^[ \t]+/, '');
	for (let n = Math.min(s.length, suf.length); n > 0; n--) {
		if (suf.startsWith(s.slice(s.length - n)) && s.slice(s.length - n).trim()) { s = s.slice(0, s.length - n); break; }
	}
	// Don't leave trailing blank lines; cap length.
	s = s.replace(/\s+$/, m => m.includes('\n') ? '' : m);
	const lines = s.split('\n');
	if (lines.length > 12) { s = lines.slice(0, 12).join('\n'); }
	return s.trim() ? s : '';
}
