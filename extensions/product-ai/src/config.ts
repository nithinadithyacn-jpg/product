/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { ModelInfo, PROVIDER_LABELS, ProviderKind, providerNeedsKey } from './providers';

const SECRET_PREFIX = 'productAi.apiKey.';
const SELECTED_MODEL_KEY = 'productAi.selectedModel';

export class Config {
	constructor(private readonly ctx: vscode.ExtensionContext) { }

	get models(): ModelInfo[] {
		const list = vscode.workspace.getConfiguration('productAi').get<ModelInfo[]>('models') ?? [];
		return list.filter(m => m && m.id && m.provider);
	}

	get selectedModel(): ModelInfo | undefined {
		const models = this.models;
		const saved = this.ctx.globalState.get<string>(SELECTED_MODEL_KEY);
		return models.find(m => modelKey(m) === saved) ?? models[0];
	}

	async selectModel(key: string): Promise<void> {
		await this.ctx.globalState.update(SELECTED_MODEL_KEY, key);
	}

	get autoRunCommands(): boolean {
		return vscode.workspace.getConfiguration('productAi').get<boolean>('autoRunCommands', false);
	}

	get maxAgentSteps(): number {
		return vscode.workspace.getConfiguration('productAi').get<number>('maxAgentSteps', 40);
	}

	get rulesText(): string {
		return vscode.workspace.getConfiguration('productAi').get<string>('rules', '');
	}

	getApiKey(provider: ProviderKind): Thenable<string | undefined> {
		return this.ctx.secrets.get(SECRET_PREFIX + provider);
	}

	async removeApiKey(provider: ProviderKind): Promise<void> {
		await this.ctx.secrets.delete(SECRET_PREFIX + provider);
	}

	async hasKeyFor(model: ModelInfo): Promise<boolean> {
		return !providerNeedsKey(model.provider) || !!(await this.getApiKey(model.provider));
	}

	async promptForApiKey(provider?: ProviderKind): Promise<boolean> {
		if (!provider) {
			const pick = await vscode.window.showQuickPick(
				(Object.keys(PROVIDER_LABELS) as ProviderKind[]).map(p => ({ label: PROVIDER_LABELS[p], provider: p })),
				{ title: 'Product AI: choose a provider' });
			if (!pick) { return false; }
			provider = pick.provider;
		}
		const key = await vscode.window.showInputBox({
			title: `API key for ${PROVIDER_LABELS[provider]}`,
			prompt: 'Stored securely in your OS keychain. Leave empty to remove the key.',
			password: true,
			ignoreFocusOut: true,
		});
		if (key === undefined) { return false; }
		if (key.trim()) {
			await this.ctx.secrets.store(SECRET_PREFIX + provider, key.trim());
			vscode.window.showInformationMessage(`Product AI: saved API key for ${PROVIDER_LABELS[provider]}.`);
		} else {
			await this.ctx.secrets.delete(SECRET_PREFIX + provider);
			vscode.window.showInformationMessage(`Product AI: removed API key for ${PROVIDER_LABELS[provider]}.`);
		}
		return true;
	}
}

export function modelKey(m: ModelInfo): string {
	return `${m.provider}:${m.id}`;
}
