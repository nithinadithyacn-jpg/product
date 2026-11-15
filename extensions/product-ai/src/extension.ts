/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { Agent } from './agent';
import { ChangeTracker, ORIGINAL_SCHEME } from './changes';
import { ChatViewProvider } from './chatView';
import { Config } from './config';
import { InlineEditController } from './inlineEdit';

export function activate(context: vscode.ExtensionContext): void {
	const config = new Config(context);
	const tracker = new ChangeTracker();
	const agent = new Agent(config, tracker);
	const chat = new ChatViewProvider(context.extensionUri, config, tracker, agent);
	const inline = new InlineEditController(config);

	context.subscriptions.push(
		inline,
		vscode.workspace.registerTextDocumentContentProvider(ORIGINAL_SCHEME, tracker),
		vscode.window.registerWebviewViewProvider(ChatViewProvider.viewId, chat, { webviewOptions: { retainContextWhenHidden: true } }),

		vscode.commands.registerCommand('productAi.openChat', () => {
			const ed = vscode.window.activeTextEditor;
			let prefill: string | undefined;
			if (ed && !ed.selection.isEmpty) {
				const rel = vscode.workspace.asRelativePath(ed.document.uri);
				prefill = `About ${rel} lines ${ed.selection.start.line + 1}-${ed.selection.end.line + 1}:\n`;
			}
			return chat.focus(prefill);
		}),
		vscode.commands.registerCommand('productAi.newChat', () => { chat.newChat(); return chat.focus(); }),
		vscode.commands.registerCommand('productAi.setApiKey', () => config.promptForApiKey()),
		vscode.commands.registerCommand('productAi.inlineEdit', () => inline.run()),
		vscode.commands.registerCommand('productAi.inlineEdit.accept', () => inline.accept()),
		vscode.commands.registerCommand('productAi.inlineEdit.reject', () => inline.reject()),
		vscode.commands.registerCommand('productAi.acceptAll', () => tracker.accept()),
		vscode.commands.registerCommand('productAi.rejectAll', () => tracker.reject()),
	);
}

export function deactivate(): void { }
