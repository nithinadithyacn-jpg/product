/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as os from 'os';
import { ChatMessage, ModelInfo, streamChat, ToolResult } from './providers';
import { ChangeTracker, readSnapshot } from './changes';
import { Mode, Question, resolvePath, runTool, toolSpecsFor, workspaceRoot } from './tools';
import { Config } from './config';

export interface AgentUI {
	assistantStart(): void;
	text(delta: string): void;
	toolStart(id: string, name: string, input: any): void;
	toolEnd(id: string, name: string, input: any, ok: boolean, summary: string | undefined, fileUri: vscode.Uri | undefined): void;
	approveCommand(id: string, command: string): Promise<boolean>;
	askQuestions(id: string, questions: Question[]): Promise<string>;
	planReady(uri: vscode.Uri, title: string): void;
}

export interface TurnRecord {
	id: string;
	text: string;
	historyIndex: number;
}

export interface AgentState {
	history: ChatMessage[];
	turns: TurnRecord[];
}

const FILE_TOOLS = new Set(['edit_file', 'write_file', 'delete_file', 'write_plan']);

export class Agent {
	private history: ChatMessage[] = [];
	private turns: TurnRecord[] = [];

	constructor(private readonly config: Config, private readonly tracker: ChangeTracker, state?: AgentState) {
		if (state) {
			this.history = state.history ?? [];
			this.turns = state.turns ?? [];
		}
	}

	get state(): AgentState {
		return { history: this.history, turns: this.turns };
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

	async run(turnId: string, userText: string, mode: Mode, model: ModelInfo, ui: AgentUI, signal: AbortSignal): Promise<void> {
		this.tracker.beginCheckpoint(turnId);
		this.turns.push({ id: turnId, text: userText, historyIndex: this.history.length });
		this.history.push({ role: 'user', content: await expandContext(userText, mode) });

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
				let planUri: vscode.Uri | undefined;
				const out = await runTool(call.name, call.input, {
					tracker: this.tracker,
					signal,
					approveCommand: async cmd => this.config.autoRunCommands || ui.approveCommand(call.id, cmd),
					askQuestions: qs => ui.askQuestions(call.id, qs),
					onPlan: (uri, title) => { planUri = uri; ui.planReady(uri, title); },
				});
				let fileUri: vscode.Uri | undefined = planUri;
				if (!fileUri && FILE_TOOLS.has(call.name) && out.fileChanged) {
					try { fileUri = resolvePath(call.input?.path); } catch { /* ignore */ }
				}
				ui.toolEnd(call.id, call.name, call.input, !out.isError, out.summary, fileUri);
				results.push({ id: call.id, name: call.name, content: out.content, isError: out.isError });
			}
			this.history.push({ role: 'tool', results });
			if (signal.aborted) { return; }
		}
		ui.assistantStart();
		ui.text(`\n\n_Paused after ${this.config.maxAgentSteps} steps. Send "continue" to keep going._`);
	}
}

// ---------------------------------------------------------------------------

/** Adds the active editor context and the contents of @-mentioned files. */
async function expandContext(userText: string, mode: Mode): Promise<string> {
	let out = userText;
	const mentions = [...new Set([...userText.matchAll(/(?:^|\s)@([\w./\\-]+[\w])/g)].map(m => m[1]))].slice(0, 10);
	const attached: string[] = [];
	for (const m of mentions) {
		try {
			const uri = resolvePath(m);
			const text = await readSnapshot(uri);
			if (text !== undefined && !text.includes('\u0000')) {
				attached.push(`<file path="${m}">\n${text.length > 60_000 ? text.slice(0, 60_000) + '\n… (truncated)' : text}\n</file>`);
			}
		} catch { /* not a file */ }
	}
	if (attached.length) { out += `\n\n<attached_files>\n${attached.join('\n')}\n</attached_files>`; }

	const ed = vscode.window.activeTextEditor;
	if (ed && ed.document.uri.scheme === 'file') {
		const rel = vscode.workspace.asRelativePath(ed.document.uri);
		let ctx = `Active file: ${rel} (cursor at line ${ed.selection.active.line + 1})`;
		if (!ed.selection.isEmpty) {
			const sel = ed.document.getText(ed.selection);
			if (sel.length < 20_000) {
				ctx += `\nSelected lines ${ed.selection.start.line + 1}-${ed.selection.end.line + 1}:\n\`\`\`${ed.document.languageId}\n${sel}\n\`\`\``;
			}
		}
		out += `\n\n<editor_context>\n${ctx}\n</editor_context>`;
	}
	if (mode === 'plan') { out += `\n\n(Plan mode: research and write a plan; do not implement yet.)`; }
	return out;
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

const MODE_INTRO: Record<Mode, string> = {
	agent: `You are in Agent mode: you can read, search, create, edit and delete files, run shell commands, open the built-in browser, and ask the user clarifying questions, to complete their request end to end.`,
	plan: `You are in Plan mode. Research the codebase (read-only), ask clarifying questions with ask_questions if a decision would change the plan, then save a concrete implementation plan with write_plan. Do not implement the plan. After saving, reply with a 2-3 sentence summary.`,
	ask: `You are in Ask mode: you can read and search the workspace but cannot change files or run commands. Answer questions and propose changes as code blocks.`,
};

async function buildSystemPrompt(mode: Mode, userRules: string): Promise<string> {
	const root = workspaceRoot();
	const projectRules = await readRules();
	const lines = [
		`You are Product AI, an expert software engineer working inside the Product code editor.`,
		MODE_INTRO[mode],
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
		`- After changes, run the project's build, type-check or tests with run_command when practical, and fix what breaks.`,
		`- For web apps, start the dev server only if the user asks; you can open a running URL with open_browser.`,
		`- Never run destructive commands (rm -rf, git reset --hard, force pushes, dropping databases) unless the user explicitly asked.`,
		`- All file paths are relative to the workspace root. Files the user mentions as @path are attached to their message.`,
		`- The user reviews your file changes as diffs, so don't paste whole files into chat.`,
		`- Be concise. Finish with a short summary of what changed and anything the user should do next. Use Markdown.`,
	];
	if (projectRules) { lines.push('', `Project rules (follow these):`, projectRules); }
	if (userRules.trim()) { lines.push('', `User rules (follow these):`, userRules.trim()); }
	return lines.join('\n');
}
