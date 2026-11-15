/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Ctrl+K: edit the selection (or generate at the cursor) from a short instruction.
// The result is applied immediately, highlighted, and kept pending until Accept / Reject.

import * as vscode from 'vscode';
import { Config } from './config';
import { PROVIDER_LABELS, streamChat } from './providers';

interface Session {
	doc: vscode.TextDocument;
	start: number;          // offset where the new text begins
	newLength: number;      // length of the inserted text
	original: string;       // text that was replaced
	applying: boolean;
}

const CONTEXT_KEY = 'productAi.inlineEditPending';
const CONTEXT_LINES = 120;

export class InlineEditController implements vscode.CodeLensProvider, vscode.Disposable {
	private session: Session | undefined;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly addedDecoration = vscode.window.createTextEditorDecorationType({
		isWholeLine: true,
		backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
		overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
		overviewRulerLane: vscode.OverviewRulerLane.Left,
	});
	private readonly _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
	readonly onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;

	constructor(private readonly config: Config) {
		this.disposables.push(
			vscode.languages.registerCodeLensProvider({ scheme: 'file' }, this),
			vscode.languages.registerCodeLensProvider({ scheme: 'untitled' }, this),
			vscode.workspace.onDidChangeTextDocument(e => {
				// Any edit the user makes in that document counts as accepting the suggestion.
				if (this.session && !this.session.applying && e.document === this.session.doc && e.contentChanges.length) { this.finish(); }
			}),
			vscode.window.onDidChangeVisibleTextEditors(() => this.decorate()),
		);
	}

	dispose(): void {
		this.finish();
		this.addedDecoration.dispose();
		this.disposables.forEach(d => d.dispose());
	}

	async run(): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		if (!editor) { return; }
		if (this.session) { this.finish(); }

		const model = this.config.selectedModel;
		if (!model) { vscode.window.showWarningMessage('Product AI: no model configured.'); return; }
		if (!(await this.config.hasKeyFor(model))) {
			const pick = await vscode.window.showWarningMessage(`Product AI: add your ${PROVIDER_LABELS[model.provider]} API key first.`, 'Set API Key');
			if (pick) { await this.config.promptForApiKey(model.provider); }
			return;
		}

		const doc = editor.document;
		let sel = editor.selection;
		const generating = sel.isEmpty;
		if (!generating) {
			// Expand to whole lines so the model sees complete statements.
			sel = new vscode.Selection(doc.lineAt(sel.start.line).range.start, sel.end.character === 0 && sel.end.line > sel.start.line
				? doc.lineAt(sel.end.line - 1).range.end
				: doc.lineAt(sel.end.line).range.end);
		}

		const instruction = await vscode.window.showInputBox({
			title: generating ? `Generate code (${model.label || model.id})` : `Edit selection (${model.label || model.id})`,
			placeHolder: generating ? 'Describe the code to insert here…' : 'Describe the change, e.g. "add error handling"',
			ignoreFocusOut: true,
		});
		if (!instruction?.trim()) { return; }

		const original = doc.getText(sel);
		const before = doc.getText(new vscode.Range(new vscode.Position(Math.max(0, sel.start.line - CONTEXT_LINES), 0), sel.start));
		const after = doc.getText(new vscode.Range(sel.end, doc.lineAt(Math.min(doc.lineCount - 1, sel.end.line + CONTEXT_LINES)).range.end));
		const rel = vscode.workspace.asRelativePath(doc.uri);

		const system = [
			'You are a precise code-editing engine inside a code editor.',
			generating
				? 'Write the code to insert at <CURSOR>, following the instruction.'
				: 'Rewrite the code inside <SELECTION> following the instruction.',
			'Return ONLY the resulting code for that region, in a single fenced code block, with no explanation.',
			'Keep the surrounding indentation and code style. Do not repeat code from outside the region.',
		].join('\n');
		const user = [
			`File: ${rel} (language: ${doc.languageId})`,
			`Instruction: ${instruction}`,
			'',
			'```',
			before + (generating ? '<CURSOR>' : `<SELECTION>\n${original}\n</SELECTION>`) + after,
			'```',
		].join('\n');

		const apiKey = await this.config.getApiKey(model.provider);
		const result = await vscode.window.withProgress({
			location: vscode.ProgressLocation.Notification,
			title: `Product AI: ${generating ? 'generating' : 'editing'}…`,
			cancellable: true,
		}, async (_progress, token) => {
			const ac = new AbortController();
			token.onCancellationRequested(() => ac.abort());
			try {
				const res = await streamChat({ model, apiKey, system, messages: [{ role: 'user', content: user }], signal: ac.signal, maxTokens: 8000 });
				return extractCode(res.text);
			} catch (e: any) {
				if (e?.name !== 'AbortError') { vscode.window.showErrorMessage(`Product AI: ${e?.message ?? e}`); }
				return undefined;
			}
		});
		if (result === undefined || doc.isClosed) { return; }

		let text = result;
		if (!generating && original.endsWith('\n') && !text.endsWith('\n')) { text += '\n'; }

		const start = doc.offsetAt(sel.start);
		const s: Session = { doc, start, newLength: text.length, original, applying: true };
		this.session = s;
		const edit = new vscode.WorkspaceEdit();
		edit.replace(doc.uri, sel, text);
		const ok = await vscode.workspace.applyEdit(edit);
		s.applying = false;
		if (!ok) { this.session = undefined; return; }
		s.newLength = text.length;
		await vscode.commands.executeCommand('setContext', CONTEXT_KEY, true);
		this.decorate();
		this._onDidChangeCodeLenses.fire();
	}

	async accept(): Promise<void> {
		this.finish();
	}

	async reject(): Promise<void> {
		const s = this.session;
		if (!s) { return; }
		s.applying = true;
		const range = new vscode.Range(s.doc.positionAt(s.start), s.doc.positionAt(s.start + s.newLength));
		const edit = new vscode.WorkspaceEdit();
		edit.replace(s.doc.uri, range, s.original);
		await vscode.workspace.applyEdit(edit);
		this.finish();
	}

	provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
		const s = this.session;
		if (!s || doc !== s.doc) { return []; }
		const range = new vscode.Range(doc.positionAt(s.start), doc.positionAt(s.start));
		return [
			new vscode.CodeLens(range, { title: '$(check) Accept (Ctrl+Enter)', command: 'productAi.inlineEdit.accept' }),
			new vscode.CodeLens(range, { title: '$(close) Reject (Ctrl+Backspace)', command: 'productAi.inlineEdit.reject' }),
		];
	}

	private decorate(): void {
		for (const ed of vscode.window.visibleTextEditors) {
			const s = this.session;
			if (s && ed.document === s.doc && s.newLength > 0) {
				const end = s.doc.positionAt(s.start + s.newLength);
				const endLine = end.character === 0 && end.line > 0 ? end.line - 1 : end.line;
				ed.setDecorations(this.addedDecoration, [new vscode.Range(s.doc.positionAt(s.start).line, 0, endLine, 0)]);
			} else {
				ed.setDecorations(this.addedDecoration, []);
			}
		}
	}

	private finish(): void {
		if (!this.session) { return; }
		this.session = undefined;
		this.decorate();
		this._onDidChangeCodeLenses.fire();
		vscode.commands.executeCommand('setContext', CONTEXT_KEY, false);
	}
}

export function extractCode(text: string): string {
	const fence = /```[^\n]*\n([\s\S]*?)\n?```/.exec(text);
	if (fence) { return fence[1]; }
	const open = /```[^\n]*\n([\s\S]*)$/.exec(text); // unterminated fence
	return open ? open[1] : text.trim();
}
