/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as os from 'os';
import { ChatMessage, ModelInfo, streamChat, ToolResult } from './providers';
import { ChangeTracker, readSnapshot } from './changes';
import { runTool, toolSpecsFor, workspaceRoot } from './tools';
import { Config } from './config';

export type AgentMode = 'agent' | 'ask';

export interface AgentUI {
	assistantStart(): void;
	text(delta: string): void;
	toolStart(id: string, name: string, input: any): void;
	toolEnd(id: string, ok: boolean, summary: string | undefined): void;
	approveCommand(id: string, command: string): Promise<boolean>;
}

interface Turn {
	id: string;
	text: string;
	historyIndex: number; // index into history where this turn's user message sits
}

export class Agent {
	private history: ChatMessage[] = [];
	private turns: Turn[] = [];

	constructor(private readonly config: Config, private readonly tracker: ChangeTracker) { }

	reset(): void {
		this.history = [];
		this.turns = [];
	}

	get isEmpty(): boolean {
		return this.history.length === 0;
	}

	/** Rolls back files and conversation to just before turn `id`. Returns the turn's original text. */
	async restoreTo(id: string): Promise<{ text: string; filesRestored: number } | undefined> {
		const idx = this.turns.findIndex(t => t.id === id);
		if (idx === -1) { return undefined; }
		const turn = this.turns[idx];
		const filesRestored = await this.tracker.restoreCheckpoint(id);
		this.history = this.history.slice(0, turn.historyIndex);
		this.turns = this.turns.slice(0, idx);
		return { text: turn.text, filesRestored };
	}

	async run(turnId: string, userText: string, mode: AgentMode, model: ModelInfo, ui: AgentUI, signal: AbortSignal): Promise<void> {
		this.tracker.beginCheckpoint(turnId);
		this.turns.push({ id: turnId, text: userText, historyIndex: this.history.length });
		this.history.push({ role: 'user', content: await withEditorContext(userText) });

		const apiKey = await this.config.getApiKey(model.provider);
		const system = await buildSystemPrompt(mode, this.config.rulesText);
		const tools = toolSpecsFor(mode);

		for (let step = 0; step < this.config.maxAgentSteps; step++) {
			if (signal.aborted) { return; }
			ui.assistantStart();
			const res = await streamChat({ model, apiKey, system, messages: this.history, tools, signal, onText: d => ui.text(d) });
			this.history.push({ role: 'assistant', text: res.text, toolCalls: res.toolCalls });
			if (!res.toolCalls.length) { return; }

			const results: ToolResult[] = [];
			for (const call of res.toolCalls) {
				if (signal.aborted) {
					results.push({ id: call.id, name: call.name, content: 'Cancelled by the user.', isError: true });
					continue;
				}
				ui.toolStart(call.id, call.name, call.input);
				const out = await runTool(call.name, call.input, {
					tracker: this.tracker,
					signal,
					approveCommand: async cmd => this.config.autoRunCommands || ui.approveCommand(call.id, cmd),
				});
				ui.toolEnd(call.id, !out.isError, out.summary);
				results.push({ id: call.id, name: call.name, content: out.content, isError: out.isError });
			}
			this.history.push({ role: 'tool', results });
			if (signal.aborted) { return; }
		}
		ui.assistantStart();
		ui.text(`\n\n_Stopped after ${this.config.maxAgentSteps} steps. Send "continue" to keep going._`);
	}
}

// ---------------------------------------------------------------------------

async function withEditorContext(userText: string): Promise<string> {
	const ed = vscode.window.activeTextEditor;
	if (!ed || ed.document.uri.scheme !== 'file') { return userText; }
	const rel = vscode.workspace.asRelativePath(ed.document.uri);
	let ctx = `\n\n<editor_context>\nActive file: ${rel} (cursor at line ${ed.selection.active.line + 1})`;
	if (!ed.selection.isEmpty) {
		const sel = ed.document.getText(ed.selection);
		if (sel.length < 20_000) {
			ctx += `\nSelected lines ${ed.selection.start.line + 1}-${ed.selection.end.line + 1}:\n\`\`\`${ed.document.languageId}\n${sel}\n\`\`\``;
		}
	}
	return userText + ctx + '\n</editor_context>';
}

async function readRules(): Promise<string> {
	const root = workspaceRoot();
	if (!root) { return ''; }
	const parts: string[] = [];
	for (const name of ['.product/rules.md', 'AGENTS.md']) {
		const text = await readSnapshot(vscode.Uri.joinPath(root, name));
		if (text?.trim()) { parts.push(`From ${name}:\n${text.trim().slice(0, 20_000)}`); }
	}
	return parts.join('\n\n');
}

async function buildSystemPrompt(mode: AgentMode, userRules: string): Promise<string> {
	const root = workspaceRoot();
	const projectRules = await readRules();
	const lines = [
		`You are Product AI, an expert software engineer working inside the Product code editor.`,
		mode === 'agent'
			? `You are in Agent mode: you can read, search, create, edit and delete files and run shell commands in the user's workspace to complete their request end to end.`
			: `You are in Ask mode: you can read and search the workspace but cannot change files or run commands. Answer questions and propose changes as code blocks.`,
		``,
		`Environment:`,
		`- OS: ${os.platform()} (${os.release()})`,
		`- Workspace root: ${root ? root.fsPath : '(no folder open)'}`,
		`- Date: ${new Date().toDateString()}`,
		``,
		`How to work:`,
		`- Explore before changing: use list_dir, find_files, search_text and read_file to understand the relevant code.`,
		`- Make focused, minimal edits that match the existing style. Use edit_file with an exact, unique old_string; read the file first.`,
		`- Use write_file only for new files or full rewrites of small files.`,
		`- After changes, run the project's build, type-check or tests with run_command when that is practical, and fix what breaks.`,
		`- Never run destructive commands (rm -rf, git reset --hard, force pushes, dropping databases) unless the user explicitly asked.`,
		`- All file paths are relative to the workspace root.`,
		`- The user reviews your file changes as diffs and can accept or reject them, so just make the changes; don't paste whole files into chat.`,
		`- Finish with a short summary of what you changed and anything the user should do next. Use Markdown.`,
	];
	if (projectRules) { lines.push('', `Project rules (follow these):`, projectRules); }
	if (userRules.trim()) { lines.push('', `User rules (follow these):`, userRules.trim()); }
	return lines.join('\n');
}
